import { nativeLabels, nativeText, withNativeLocale } from './native-locale.mjs';
import http from 'node:http';
import { Buffer } from 'node:buffer';
import { randomBytes, timingSafeEqual } from 'node:crypto';
import { networkInterfaces } from 'node:os';
import { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { gzipSync } from 'node:zlib';
import { ANSWER_LOG_MIN_BYTES } from './answer-log.mjs';
import { NATIVE_METHODS } from './native-bridge.mjs';
import { cleanClient, understands } from './native-client.mjs';
import { CONFIG_VERSION } from './native-config.mjs';
import { NATIVE_PAGE_METHODS } from './native-pages.mjs';
import { BOARD_FIELDS, BOARD_MESSAGES, BOARD_SYNC } from './native-board-sync.mjs';
import { COMPACT_TOOL_REFERENCES, CONVERSATION_SYNC } from './native-conversation-sync.mjs';
import { videoCover } from './native-video-cover.mjs';
import { videoByteRange } from './native-videos.mjs';

const API = '/api/v1';
const ROUTES = Object.freeze({
  connect: `${API}/connect`,
  disconnect: `${API}/disconnect`,
  events: `${API}/events`,
  probe: `${API}/probe`,
  request: `${API}/request`,
  upload: `${API}/file/upload`,
  video: `${API}/file/video`,
  videoCover: `${API}/file/video/cover`,
  videoStream: `${API}/file/video/stream`,
});
const VIDEO_TICKET = /^[A-Za-z0-9_-]{43}$/u;
const VIDEO_TICKET_IDLE_MS = 10 * 60_000;
// What one request of the phone may weigh: nine pictures with no limit of their own (owner, 2026-11-17) can be a few tens of megabytes, which the 28 MB that stood here refused.
const MAX_REQUEST_BYTES = 128 * 1024 * 1024;
const MAX_PREAUTH_BYTES = 4 * 1024;
const DEFAULT_BUFFERED_BYTES = 8 * 1024 * 1024;
const MAX_EVENTS = 128;
const MAX_EVENT_BYTES = 8 * 1024 * 1024;
const MAX_POLL_MS = 25_000;
const BOARD_UPDATE_WAIT_MS = 2_500;
const CLIENT_CAPABILITIES = new Set(['lists.push', BOARD_SYNC, BOARD_MESSAGES, BOARD_FIELDS, CONVERSATION_SYNC, COMPACT_TOOL_REFERENCES, CONFIG_VERSION]);
const IDLE_TIMEOUT_MS = 2 * 60_000;
// A phone that asked this computer for anything within this long is in front of its owner: the App holds an events request open and asks again at once, so one that has gone quiet for longer has
// been put away (its connection is kept two minutes more). Only a phone that is away is woken by Apple (native-board-wake.mjs); one in front is told on its connection.
const LIVE_WINDOW_MS = 45_000;
const REQUEST_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const NONCE = /^[A-Za-z0-9_-]{16,128}$/;
// Restricted tunnels exclude files, video and DSH pages. Older relays can grant image access separately.
const RELAY_MAX_REQUEST_BYTES = 1024 * 1024;
const RELAY_BLOCKED_METHODS = new Set(['session.file', 'file.upload', ...NATIVE_PAGE_METHODS]);
const RELAY_IMAGE_METHODS = new Set(['session.attachment', 'assistant.reply.image']);

function refusesRelayRPC(method, params, images) {
  if (RELAY_BLOCKED_METHODS.has(method)) return true;
  if (RELAY_IMAGE_METHODS.has(method)) return !images || params.kind === 'video';
  if (method === 'assistant.forward' && Array.isArray(params.files) && params.files.length > 0) return true;
  if (['session.send', 'assistant.forward', 'issue.create'].includes(method) && Array.isArray(params.attachments)) {
    return params.attachments.some((item) => !images || item?.receiptId !== undefined);
  }
  return false;
}

const SAFE_ERRORS = nativeLabels(Object.freeze({
  AUTH_FAILED: '配对已失效，请重新配对。',
  AUTH_REQUIRED: '请更新电脑端的 dudu 插件。',
  BAD_REQUEST: '请求参数不正确。',
  DISCONNECTED: '请重新连接电脑。',
  DUPLICATE_REQUEST: '请求标识已在使用。',
  FORBIDDEN: '电脑拒绝了此操作。',
  INVALID_ATTACHMENT: '图片格式或大小不符合要求。',
  LIMIT_EXCEEDED: '请求内容过大。',
  METHOD_NOT_ALLOWED: '不支持此操作。',
  NOT_FOUND: '找不到请求的会话或项目。',
  PERMISSION_UNSUPPORTED: '当前桌面服务不支持从手机修改权限预设。',
  RESULT_UNKNOWN: '请求可能已在电脑执行，请检查会话状态。',
  STALE_APPROVAL: '此审批已失效或无法由手机处理。',
  TOO_MANY_REQUESTS: '请求过多，请稍后重试。',
  UNAUTHORIZED: '配对已失效，请重新配对。',
  UNSUPPORTED: '此操作暂不受支持。',
  UPSTREAM_ERROR: '桌面服务拒绝了此操作。',
  UPSTREAM_UNAVAILABLE: '桌面服务暂时无法完成此操作。',
}));

// Relay compresses large JSON replies if the phone advertises gzip. Direct replies stay uncompressed.
const GZIP_MIN_BYTES = 1024;
const gzipAnswers = new WeakSet();
export const acceptsGzip = (header) => typeof header === 'string' && header.split(',').some((part) => {
  const [coding, ...parameters] = part.trim().toLowerCase().split(';').map((item) => item.trim());
  if (coding !== 'gzip' && coding !== '*') return false;
  const weight = parameters.find((item) => item.startsWith('q='));
  return weight === undefined || Number(weight.slice(2)) > 0;
});

// Only authenticated RPCs and event polls attach local diagnostics to their replies.
const answerContexts = new WeakMap();
const LIST_METHODS = new Set(['board.list', 'inbox.list', 'session.list', 'navigation.get', 'config.get']);

function trafficKind(method, value) {
  if (value.ok === false) return 'error';
  if (method === 'events') {
    if (value.board?.reset === true) return 'board-reset';
    if (value.board) return 'board-delta';
    return value.events.length ? 'batch' : 'idle';
  }
  if (LIST_METHODS.has(method)) {
    const result = value.result;
    if (result?.outcome && result.outcome !== 'success') return 'error';
    if (result?.unchanged === true || method === 'config.get' && result?.v && !Object.hasOwn(result, 'd')) return 'unchanged';
    if (result?.delta || Array.isArray(result?.patches) || Array.isArray(result?.rowPatches)) return 'delta';
    return 'list';
  }
}

const reply = (response, status, value) => {
  if (response.writableEnded || response.destroyed) return;
  let body = Buffer.from(JSON.stringify(value));
  const raw = body.length;
  const headers = {
    'cache-control': 'no-store',
    'content-type': 'application/json; charset=utf-8',
    'referrer-policy': 'no-referrer',
    'x-content-type-options': 'nosniff',
  };
  if (body.length >= GZIP_MIN_BYTES && gzipAnswers.has(response)) {
    body = gzipSync(body);
    headers['content-encoding'] = 'gzip';
    headers.vary = 'Accept-Encoding';
  }
  const context = answerContexts.get(response);
  if (context?.recordTraffic) {
    const { method, relay, requestBytes } = context;
    const entry = { method, kind: trafficKind(method, value), relay, requestBytes, responseBytes: body.length };
    response.once('finish', () => context.recordTraffic(entry));
  }
  headers['content-length'] = body.length;
  response.writeHead(status, headers);
  response.end(body);
  if (context?.record && raw >= ANSWER_LOG_MIN_BYTES) context.record({ method: context.method, raw, sent: body.length, relay: context.relay, ms: Date.now() - context.started });
};

const errorValue = (error) => {
  const code = Object.hasOwn(SAFE_ERRORS, error?.code) ? error.code : 'UPSTREAM_UNAVAILABLE';
  return { code, message: SAFE_ERRORS[code] };
};

class HTTPError extends Error {
  constructor(status, code) {
    super(code);
    this.status = status;
    this.code = code;
  }
}

async function readJson(request, maximumBytes = MAX_REQUEST_BYTES) {
  const contentType = String(request.headers['content-type'] ?? '').split(';', 1)[0].trim().toLowerCase();
  if (contentType !== 'application/json') throw new HTTPError(415, 'BAD_REQUEST');
  const length = request.headers['content-length'];
  if (length !== undefined && (!/^\d+$/u.test(length) || Number(length) > maximumBytes)) {
    throw new HTTPError(413, 'LIMIT_EXCEEDED');
  }
  const chunks = [];
  let size = 0;
  for await (const chunk of request) {
    size += chunk.length;
    if (size > maximumBytes) throw new HTTPError(413, 'LIMIT_EXCEEDED');
    chunks.push(chunk);
  }
  if (!size) throw new HTTPError(400, 'BAD_REQUEST');
  try {
    return { body: JSON.parse(Buffer.concat(chunks).toString('utf8')), bytes: size };
  } catch {
    throw new HTTPError(400, 'BAD_REQUEST');
  }
}

function bearerToken(request) {
  const authorization = request.headers.authorization;
  if (typeof authorization !== 'string' || authorization.length > 64) return undefined;
  const match = /^Bearer ([A-Za-z0-9_-]{43})$/u.exec(authorization);
  return match?.[1];
}

function isRecord(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

export function localAddress() {
  const addresses = Object.values(networkInterfaces()).flat().filter(
    (item) => item && item.family === 'IPv4' && !item.internal,
  );
  return addresses.find((item) => /^192\.168\.|^10\.|^172\.(1[6-9]|2\d|3[01])\./u.test(item.address))?.address
    ?? addresses[0]?.address ?? '127.0.0.1';
}

export function equalProof(expected, received) {
  if (typeof expected !== 'string' || typeof received !== 'string'
    || !/^[A-Za-z0-9_-]{43}$/u.test(expected) || !/^[A-Za-z0-9_-]{43}$/u.test(received)) return false;
  const left = Buffer.from(expected);
  const right = Buffer.from(received);
  return left.length === right.length && timingSafeEqual(left, right);
}

export async function probeNativeAddress(address, nonce = randomBytes(24).toString('base64url'), {
  timeoutMs = 8000,
} = {}) {
  let url;
  try {
    url = new URL(address);
    if (url.protocol === 'ws:') url.protocol = 'http:';
    else if (url.protocol === 'wss:') url.protocol = 'https:';
    if (!['http:', 'https:'].includes(url.protocol) || url.pathname !== '/'
      || url.username || url.password || url.search || url.hash || !NONCE.test(nonce)) {
      throw new Error('Invalid dudu address');
    }
    url.pathname = ROUTES.probe;
  } catch {
    throw new Error(nativeText('连接地址格式不正确。'));
  }
  let response;
  try {
    response = await fetch(url, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ nonce }),
      cache: 'no-store',
      redirect: 'error',
      signal: AbortSignal.timeout(timeoutMs),
    });
  } catch {
    throw new Error(nativeText('连接地址未连接到这台电脑，请检查地址、TLS 证书和网络配置。'));
  }
  if (!response.ok) throw new Error(nativeText('连接地址未连接到兼容的 dudu 服务。'));
  let value;
  try { value = await response.json(); } catch { throw new Error(nativeText('探测响应格式不正确。')); }
  if (!isRecord(value) || value.protocol !== 1 || typeof value.proof !== 'string') {
    throw new Error(nativeText('连接地址未连接到兼容的 dudu 服务。'));
  }
  return value.proof;
}

export async function createNativeServer({
  host = '0.0.0.0',
  port = 3170,
  computer,
  pairingStore,
  dispatch,
  uploadFile,
  openVideo,
  prepareVideo,
  readVideoCover = videoCover,
  onDisconnect,
  prepareEvents,
  readBoardUpdate,
  httpHandler,
  runRequest = (operation) => operation(),
  // `{ hostId }` while Relay is on, `null` when explicitly off (clears the saved route on phones that declared `relay`), or `undefined` while not yet known / unsupported.
  relayInfo = () => undefined,
  capabilities = [],
  maxClients = 32,
  maxInflightPerClient = 32,
  maxRequestBytes = MAX_REQUEST_BYTES,
  maxBufferedBytes = DEFAULT_BUFFERED_BYTES,
  // Local large-answer diagnostics and per-method body-byte totals.
  answerLog = null,
}) {
  if (!pairingStore || typeof pairingStore.authenticate !== 'function'
    || typeof pairingStore.proof !== 'function' || typeof dispatch !== 'function') {
    throw new TypeError('Native HTTP server requires a pairing store and business dispatcher.');
  }
  const methods = new Set(NATIVE_METHODS);
  const CONNECTION_TOKEN = /^[A-Za-z0-9_-]{16,64}$/u;
  const MAX_BACKGROUND_PER_DEVICE = 4;
  const connections = new Map();
  const byToken = new Map();
  const backgroundByDevice = new Map();
  const videoTickets = new Map();
  let nextConnectionId = 0;
  let closed = false;

  const closeConnection = async (connection) => {
    if (!connection || connection.closed) return;
    connection.closed = true;
    connection.watchGeneration++;
    connection.videoWatch.abort();
    for (const transfer of connection.transfers) transfer.abort();
    dropVideoTickets(connection);
    clearTimeout(connection.idleTimer);
    connection.wakeEvents();
    byToken.delete(connection.token);
    if (connections.get(connection.deviceId) === connection) connections.delete(connection.deviceId);
    if (connection.background) {
      const group = backgroundByDevice.get(connection.deviceId);
      group?.delete(connection);
      if (group && group.size === 0) backgroundByDevice.delete(connection.deviceId);
    }
    const clearWatch = connection.clearWatch;
    connection.clearWatch = undefined;
    try { await clearWatch?.(); } catch { /* A closing client owns no lasting watch. */ }
    try { await onDisconnect?.(connection); } catch { /* Cleanup must not delay HTTP shutdown. */ }
  };

  function resolveConnection(request, deviceId) {
    const raw = request.headers['x-dudu-connection-id'];
    if (raw !== undefined) {
      if (typeof raw !== 'string' || !CONNECTION_TOKEN.test(raw)) return undefined;
      const found = byToken.get(raw);
      return found && !found.closed && found.deviceId === deviceId ? found : undefined;
    }
    return connections.get(deviceId);
  }

  function dropVideoTickets(connection) {
    for (const ticket of connection.videoTickets) videoTickets.delete(ticket);
    connection.videoTickets.clear();
  }

  const touchConnection = (connection) => {
    connection.touchedAt = Date.now();
    clearTimeout(connection.idleTimer);
    connection.idleTimer = setTimeout(() => { void closeConnection(connection); }, IDLE_TIMEOUT_MS);
    connection.idleTimer.unref?.();
  };

  const onRevoke = pairingStore.onRevoke?.((deviceId) => {
    void closeConnection(connections.get(deviceId));
    for (const connection of [...(backgroundByDevice.get(deviceId) ?? [])]) {
      void closeConnection(connection);
    }
  });

  // One handler for both listeners: the one the phones' addresses point at, and the one that only this computer hears and Relay's connection is handed on to (`relay` is true there).
  const requestListener = (relay) => (request, response) => {
    const language = request.headers['accept-language'];
    if (relay && acceptsGzip(request.headers['accept-encoding'])) gzipAnswers.add(response);
    void runRequest(() => withNativeLocale(language, () => handle(request, response, relay)))
      .catch((error) => withNativeLocale(language, () => {
        if (response.writableEnded || response.destroyed) return;
        if (response.headersSent) { response.destroy(); return; }
        const status = error instanceof HTTPError ? error.status : 503;
        const body = errorValue(error);
        reply(response, status, { ok: false, error: body });
      }));
  };
  const server = http.createServer(requestListener(false));
  let relayServer;

  function makeConnection(deviceId, clientName, { background = false } = {}) {
    const connection = {
      id: ++nextConnectionId,
      token: randomBytes(18).toString('base64url'),
      deviceId,
      background: Boolean(background),
      touchedAt: Date.now(),
      clientName,
      authenticated: true,
      closed: false,
      inFlight: new Set(),
      transfers: new Set(),
      videoTickets: new Set(),
      videoWatch: new AbortController(),
      selectedSessionId: undefined,
      watchGeneration: 0,
      clearWatch: undefined,
      events: [],
      eventBytes: 0,
      eventSequence: 0,
      eventWaiters: new Set(),
      polling: false,
      idleTimer: undefined,
      sendEvent(topic, params) {
        if (typeof topic !== 'string' || connection.closed) return false;
        const event = { id: ++connection.eventSequence, topic, params };
        const bytes = Buffer.byteLength(JSON.stringify(event));
        if (bytes > maxBufferedBytes) return false;
        // A newer snapshot of a watched conversation, and a newer "the board changed", make the one still waiting for the phone's next poll pointless.
        const replaced = topic === 'session.snapshot'
          ? (item) => item.event.topic === topic && item.event.params?.watchId === params?.watchId
          : ['board.changed', 'sessions.changed', 'inbox.changed', 'config.changed'].includes(topic) ? (item) => item.event.topic === topic : null;
        if (replaced) {
          const index = connection.events.findIndex(replaced);
          if (index >= 0) {
            connection.eventBytes -= connection.events[index].bytes;
            connection.events.splice(index, 1);
          }
        }
        connection.events.push({ event, bytes });
        connection.eventBytes += bytes;
        while (connection.events.length > MAX_EVENTS || connection.eventBytes > MAX_EVENT_BYTES) {
          connection.eventBytes -= connection.events.shift().bytes;
        }
        connection.wakeEvents();
        return true;
      },
      wakeEvents() {
        for (const wake of connection.eventWaiters) wake();
        connection.eventWaiters.clear();
      },
      async waitEvents(cursor, waitMs, signal, prepare, collectBoard, conversationCursor) {
        if (connection.polling) throw new HTTPError(409, 'TOO_MANY_REQUESTS');
        connection.polling = true;
        try {
          const until = Date.now() + waitMs;
          const collect = () => ({
            cursor: connection.eventSequence,
            events: connection.events.filter((entry) => entry.event.id > cursor).map((entry) => entry.event),
          });
          let board = collectBoard ? await collectBoard() : null;
          const currentConversation = () => conversationCursor?.startsWith(`${connection.nativeConversationSync?.watchId}:`);
          const collectConversation = () => currentConversation() ? connection.nativeConversationSync?.poll(conversationCursor) : null;
          let conversation = collectConversation();
          let result = collect();
          const interval = collectBoard ? Math.max(0, until - Date.now()) : waitMs;
          // Once a watch exists, let an in-flight initial response install its
          // cursor promptly even if this poll started without it.
          const remaining = connection.nativeConversationSync && !currentConversation() ? Math.min(1_000, interval) : interval;
          if (!board && !conversation && !result.events.length && !connection.closed && !signal.aborted && remaining > 0) {
            let wake;
            const changed = new Promise((resolve) => {
              wake = resolve;
              connection.eventWaiters.add(wake);
            });
            let timer;
            const timeout = new Promise((resolve) => {
              timer = setTimeout(resolve, remaining);
              timer.unref?.();
            });
            const aborted = new Promise((resolve) => {
              if (signal.aborted) resolve();
              else signal.addEventListener('abort', resolve, { once: true });
            });
            await Promise.race([changed, timeout, aborted]);
            clearTimeout(timer);
            connection.eventWaiters.delete(wake);
            if (collectBoard && !signal.aborted && !connection.closed) board = await collectBoard();
            conversation = collectConversation();
            result = collect();
          }
          if (prepare && result.events.length && !signal.aborted && !connection.closed) {
            result.events = await prepare(connection, result.events, signal);
          }
          return { ...result, ...(board ? { board } : {}), ...(conversation ? { conversation } : {}) };
        } finally {
          connection.polling = false;
        }
      },
      beginWatch() {
        const generation = ++connection.watchGeneration;
        connection.videoWatch.abort();
        connection.videoWatch = new AbortController();
        dropVideoTickets(connection);
        const previous = connection.clearWatch;
        connection.clearWatch = undefined;
        if (previous) void Promise.resolve(previous()).catch(() => {});
        return generation;
      },
      setWatch(cancel, generation = connection.watchGeneration) {
        if (connection.closed || generation !== connection.watchGeneration) {
          void Promise.resolve(cancel?.()).catch(() => {});
          return false;
        }
        const previous = connection.clearWatch;
        connection.clearWatch = typeof cancel === 'function' ? cancel : undefined;
        if (previous && previous !== cancel) void Promise.resolve(previous()).catch(() => {});
        return true;
      },
      async stopWatch() {
        connection.watchGeneration++;
        connection.videoWatch.abort();
        connection.videoWatch = new AbortController();
        dropVideoTickets(connection);
        const cancel = connection.clearWatch;
        connection.clearWatch = undefined;
        await cancel?.();
      },
    };
    touchConnection(connection);
    return connection;
  }

  async function authenticate(request) {
    const token = bearerToken(request);
    if (!token) throw new HTTPError(401, 'AUTH_FAILED');
    let deviceId;
    try { deviceId = await pairingStore.authenticate(token, request.headers['x-dudu-client'] === 'android' ? 'Android' : 'iPhone'); }
    catch { throw new HTTPError(503, 'UPSTREAM_UNAVAILABLE'); }
    if (!deviceId) throw new HTTPError(401, 'AUTH_FAILED');
    return deviceId;
  }

  async function boardUpdate(connection, cursor) {
    let timer;
    try {
      const deadline = new Promise((resolve) => {
        timer = setTimeout(resolve, BOARD_UPDATE_WAIT_MS, null);
        timer.unref?.();
      });
      return await Promise.race([readBoardUpdate(connection, cursor), deadline]);
    } catch {
      return null;
    } finally {
      clearTimeout(timer);
    }
  }

  async function streamVideo(request, response, ticket) {
    const entry = videoTickets.get(ticket);
    if (!entry) throw new HTTPError(404, 'NOT_FOUND');
    const { connection, source, assertCurrent, watchGeneration } = entry;
    if (connection.closed || connection.watchGeneration !== watchGeneration || entry.expiry <= Date.now()) {
      videoTickets.delete(ticket);
      connection.videoTickets.delete(ticket);
      throw new HTTPError(404, 'NOT_FOUND');
    }
    assertCurrent();
    const range = videoByteRange(request.headers.range, source.bytes);
    const headers = {
      'content-type': source.mediaType, 'accept-ranges': 'bytes', 'cache-control': 'no-store',
      'referrer-policy': 'no-referrer', 'x-content-type-options': 'nosniff',
      'content-security-policy': "default-src 'none'; sandbox",
    };
    if (!range) {
      response.writeHead(416, { ...headers, 'content-range': `bytes */${source.bytes}`, 'content-length': '0' });
      response.end();
      return;
    }
    const partial = request.headers.range !== undefined;
    headers['content-length'] = String(range.end - range.start + 1);
    if (partial) headers['content-range'] = `bytes ${range.start}-${range.end}/${source.bytes}`;
    entry.expiry = Date.now() + VIDEO_TICKET_IDLE_MS;
    touchConnection(connection);
    if (request.method === 'HEAD') {
      response.writeHead(partial ? 206 : 200, headers);
      response.end();
      return;
    }
    if (connection.transfers.size >= 4) throw new HTTPError(429, 'TOO_MANY_REQUESTS');
    const abort = new AbortController();
    const signal = AbortSignal.any([abort.signal, connection.videoWatch.signal]);
    const cancel = () => { if (!response.writableFinished) abort.abort(); };
    response.once('close', cancel);
    connection.transfers.add(abort);
    try {
      response.writeHead(partial ? 206 : 200, headers);
      const data = (async function* () {
        for await (const chunk of source.read(range.start, range.end, signal)) {
          signal.throwIfAborted();
          assertCurrent();
          entry.expiry = Date.now() + VIDEO_TICKET_IDLE_MS;
          touchConnection(connection);
          yield chunk;
        }
      })();
      await pipeline(Readable.from(data), response, { signal });
    } finally {
      response.off('close', cancel);
      abort.abort();
      connection.transfers.delete(abort);
    }
  }

  async function handle(request, response, relay = false) {
    let url;
    try { url = new URL(request.url ?? '/', 'http://dudu.local'); }
    catch { throw new HTTPError(400, 'BAD_REQUEST'); }
    const mode = relay ? request.headers['x-dudu-relay-mode'] : undefined;
    const relayMode = relay ? (mode === 'full' || mode === 'images' ? mode : 'text') : undefined;
    const restricted = relay && relayMode !== 'full';
    const relayPage = relayMode === 'full' && (url.pathname === '/web/open' || url.pathname.startsWith('/ui/'));
    if (relay && !relayPage && !url.pathname.startsWith(`${API}/`)) throw new HTTPError(404, 'NOT_FOUND');
    const relayImages = relayMode === 'images';

    const streamPrefix = `${ROUTES.videoStream}/`;
    if (url.pathname.startsWith(streamPrefix)) {
      if (restricted) throw new HTTPError(403, 'FORBIDDEN');
      const ticket = url.pathname.slice(streamPrefix.length);
      if (!VIDEO_TICKET.test(ticket) || url.search) throw new HTTPError(404, 'NOT_FOUND');
      if (!['GET', 'HEAD'].includes(request.method)) throw new HTTPError(405, 'METHOD_NOT_ALLOWED');
      await streamVideo(request, response, ticket);
      return;
    }

    if (url.pathname === ROUTES.probe) {
      if (request.method !== 'POST') throw new HTTPError(405, 'METHOD_NOT_ALLOWED');
      const { body } = await readJson(request, MAX_PREAUTH_BYTES);
      if (!isRecord(body) || typeof body.nonce !== 'string' || !NONCE.test(body.nonce)) {
        throw new HTTPError(400, 'BAD_REQUEST');
      }
      if (body.deviceId !== undefined) {
        if (typeof body.deviceId !== 'string' || !/^[A-Za-z0-9_-]{1,100}$/u.test(body.deviceId)) {
          throw new HTTPError(400, 'BAD_REQUEST');
        }
        const identity = pairingStore.routeProof?.(body.deviceId, body.nonce);
        if (!identity) throw new HTTPError(401, 'AUTH_FAILED');
        reply(response, 200, { protocol: 1, ...identity });
      } else {
        reply(response, 200, { protocol: 1, proof: pairingStore.proof(body.nonce) });
      }
      return;
    }

    if (Object.values(ROUTES).includes(url.pathname) && request.method !== 'POST') {
      throw new HTTPError(405, 'METHOD_NOT_ALLOWED');
    }

    if (url.pathname === ROUTES.connect) {
      const deviceId = await authenticate(request);
      // What the app says about itself, if it says anything: an app that predates this sends no body at all (see native-client.mjs).
      const { body: declared } = await readJson(request, MAX_PREAUTH_BYTES).catch(() => ({ body: {} }));
      const background = declared?.background === true;
      const connectedDevices = new Set([...connections.keys(), ...backgroundByDevice.keys()]);
      if (connectedDevices.size >= maxClients && !connectedDevices.has(deviceId)) {
        throw new HTTPError(429, 'TOO_MANY_REQUESTS');
      }
      if (!background) await closeConnection(connections.get(deviceId));
      const clientName = request.headers['x-dudu-client'] === 'android' ? 'Android' : 'iPhone';
      const connection = makeConnection(deviceId, clientName, { background });
      connection.client = cleanClient(declared, clientName === 'Android' ? 'android' : 'ios');
      connection.viaRelay = relay;
      connection.relayMode = relayMode;
      if (!background) {
        pairingStore.recordClient?.(deviceId, connection.client);
        connections.set(deviceId, connection);
      } else {
        let group = backgroundByDevice.get(deviceId);
        if (!group) { group = new Set(); backgroundByDevice.set(deviceId, group); }
        while (group.size >= MAX_BACKGROUND_PER_DEVICE) {
          const oldest = group.values().next().value;
          await closeConnection(oldest);
        }
        group.add(connection);
      }
      byToken.set(connection.token, connection);
      const readyComputer = typeof computer === 'function' ? computer() : computer;
      // Keep the original Relay flag for old apps. The image extension is separately opt-in.
      const knowsRelay = understands(connection.client, 'relay');
      const relayRoute = knowsRelay ? relayInfo() : undefined;
      const wantsConnectionId = background || understands(connection.client, 'connection.id');
      reply(response, 200, {
        type: 'ready', protocol: 1, computer: readyComputer, deviceId,
        ...(wantsConnectionId ? { connectionId: connection.token } : {}),
        capabilities: ['session.watch', 'attachment.image', ...capabilities.filter((name) => !CLIENT_CAPABILITIES.has(name) || understands(connection.client, name))],
        ...(restricted && knowsRelay ? { textOnly: true } : {}),
        ...(relayImages && knowsRelay && understands(connection.client, 'relay.images') ? { relayImages: true } : {}),
        ...(relayRoute?.hostId ? { relay: relayRoute } : {}),
        ...(knowsRelay && relayRoute !== undefined ? { relayEnabled: Boolean(relayRoute?.hostId) } : {}),
      });
      return;
    }

    if (url.pathname === ROUTES.disconnect) {
      const deviceId = await authenticate(request);
      const connection = resolveConnection(request, deviceId);
      if (connection) await closeConnection(connection);
      reply(response, 200, { ok: true, result: {} });
      return;
    }

    if (url.pathname === ROUTES.events) {
      const deviceId = await authenticate(request);
      const connection = resolveConnection(request, deviceId);
      if (!connection || connection.closed) throw new HTTPError(409, 'DISCONNECTED');
      // A reconfigured tunnel can reconnect between polls. Refresh the phone's ready flags.
      if (relay && connection.viaRelay && connection.relayMode !== relayMode) throw new HTTPError(409, 'DISCONNECTED');
      touchConnection(connection);
      const { body, bytes: requestBytes } = await readJson(request, MAX_PREAUTH_BYTES);
      if (!isRecord(body) || !Number.isSafeInteger(body.cursor) || body.cursor < 0
        || !Number.isSafeInteger(body.waitMs) || body.waitMs < 0 || body.waitMs > MAX_POLL_MS) {
        throw new HTTPError(400, 'BAD_REQUEST');
      }
      const boardCursor = readBoardUpdate && understands(connection.client, BOARD_SYNC) ? body.boardCursor : undefined;
      if (boardCursor !== undefined && (typeof boardCursor !== 'string' || !boardCursor || boardCursor.length > 128)) {
        throw new HTTPError(400, 'BAD_REQUEST');
      }
      const conversationCursor = understands(connection.client, CONVERSATION_SYNC) ? body.conversationCursor : undefined;
      if (conversationCursor !== undefined && (typeof conversationCursor !== 'string' || conversationCursor.length > 64
        || !conversationCursor.includes(':'))) throw new HTTPError(400, 'BAD_REQUEST');
      if (answerLog?.recordTraffic) {
        answerContexts.set(response, { method: 'events', relay, requestBytes, recordTraffic: answerLog.recordTraffic });
      }
      const abort = new AbortController();
      response.once('close', () => abort.abort());
      request.once('aborted', () => abort.abort());
      const collectBoard = boardCursor === undefined ? undefined : () => boardUpdate(connection, boardCursor);
      const result = await connection.waitEvents(body.cursor, body.waitMs, abort.signal, prepareEvents, collectBoard, conversationCursor);
      if (!response.destroyed) reply(response, 200, result);
      return;
    }

    if ([ROUTES.upload, ROUTES.video, ROUTES.videoCover, ROUTES.videoStream].includes(url.pathname)) {
      if (restricted) throw new HTTPError(403, 'FORBIDDEN');
      const deviceId = await authenticate(request);
      const connection = resolveConnection(request, deviceId);
      if (!connection || connection.closed) throw new HTTPError(409, 'DISCONNECTED');
      const id = request.headers['x-dudu-request-id'];
      if (typeof id !== 'string' || !REQUEST_ID.test(id)) throw new HTTPError(400, 'BAD_REQUEST');
      if (connection.inFlight.has(id)) throw new HTTPError(409, 'DUPLICATE_REQUEST');
      if (connection.inFlight.size >= maxInflightPerClient || connection.transfers.size >= 4) {
        throw new HTTPError(429, 'TOO_MANY_REQUESTS');
      }
      const abort = new AbortController();
      const cancel = () => { if (!response.writableFinished) abort.abort(); };
      connection.inFlight.add(id);
      connection.transfers.add(abort);
      response.once('close', cancel);
      request.once('aborted', cancel);
      touchConnection(connection);
      try {
        if (url.pathname === ROUTES.upload) {
          if (typeof uploadFile !== 'function') throw new HTTPError(400, 'UNSUPPORTED');
          if (String(request.headers['content-type'] ?? '').split(';', 1)[0].trim().toLowerCase() !== 'application/octet-stream'
            || [...url.searchParams.keys()].some((key) => !['id', 'name'].includes(key))) throw new HTTPError(400, 'BAD_REQUEST');
          const expected = request.headers['content-length'];
          if (expected !== undefined && (!/^\d+$/u.test(expected) || !Number.isSafeInteger(Number(expected)) || Number(expected) < 1)) {
            throw new HTTPError(400, 'BAD_REQUEST');
          }
          const data = (async function* () {
            let bytes = 0;
            for await (const chunk of request) {
              abort.signal.throwIfAborted();
              if (connection.closed) throw new HTTPError(409, 'DISCONNECTED');
              bytes += chunk.byteLength;
              if (!Number.isSafeInteger(bytes)) throw new HTTPError(413, 'LIMIT_EXCEEDED');
              touchConnection(connection);
              yield chunk;
            }
            if (!bytes || expected !== undefined && bytes !== Number(expected)) throw new HTTPError(400, 'BAD_REQUEST');
          })();
          const result = await uploadFile({ id: url.searchParams.get('id'), name: url.searchParams.get('name') }, data, connection, abort.signal);
          reply(response, 200, { id, ok: true, result });
        } else if (url.pathname === ROUTES.video) {
          if (typeof openVideo !== 'function') throw new HTTPError(400, 'UNSUPPORTED');
          const { body: params } = await readJson(request, MAX_PREAUTH_BYTES);
          if (!isRecord(params)) throw new HTTPError(400, 'BAD_REQUEST');
          const video = await openVideo(params, connection, abort.signal);
          response.writeHead(200, {
            'content-type': video.mediaType, 'x-dudu-file-bytes': String(video.bytes),
            'cache-control': 'no-store', 'x-content-type-options': 'nosniff',
            'content-security-policy': "default-src 'none'; sandbox",
          });
          const data = (async function* () {
            for await (const chunk of video.data) {
              abort.signal.throwIfAborted();
              touchConnection(connection);
              yield chunk;
            }
          })();
          await pipeline(Readable.from(data), response, { signal: abort.signal });
        } else {
          if (typeof prepareVideo !== 'function') throw new HTTPError(400, 'UNSUPPORTED');
          const { body: params } = await readJson(request, MAX_PREAUTH_BYTES);
          if (!isRecord(params)) throw new HTTPError(400, 'BAD_REQUEST');
          const cover = url.pathname === ROUTES.videoCover;
          const watchGeneration = connection.watchGeneration;
          const watchSignal = AbortSignal.any([abort.signal, connection.videoWatch.signal]);
          // The cover job is owned by this request. A playback ticket has its
          // own lifetime and stays fenced by the watch after this request ends.
          const { source, assertCurrent } = await prepareVideo(params, connection, cover ? watchSignal : undefined);
          watchSignal.throwIfAborted();
          assertCurrent();
          if (cover) {
            const poster = await readVideoCover(source, watchSignal);
            assertCurrent();
            reply(response, 200, { id, ok: true, result: { poster: poster ?? null } });
          } else {
            if (connection.videoTickets.size >= 8) {
              const oldest = connection.videoTickets.values().next().value;
              videoTickets.delete(oldest);
              connection.videoTickets.delete(oldest);
            }
            const ticket = randomBytes(32).toString('base64url');
            videoTickets.set(ticket, { connection, source, assertCurrent, watchGeneration, expiry: Date.now() + VIDEO_TICKET_IDLE_MS });
            connection.videoTickets.add(ticket);
            reply(response, 200, { id, ok: true, result: { ticket } });
          }
        }
      } catch (error) {
        if (response.headersSent) { response.destroy(); return; }
        if (response.destroyed) return;
        reply(response, error instanceof HTTPError ? error.status : 200, { id, ok: false, error: errorValue(error) });
      } finally {
        response.off('close', cancel);
        request.off('aborted', cancel);
        abort.abort();
        connection.inFlight.delete(id);
        connection.transfers.delete(abort);
      }
      return;
    }

    if (url.pathname === ROUTES.request) {
      const deviceId = await authenticate(request);
      const connection = resolveConnection(request, deviceId);
      if (!connection || connection.closed) throw new HTTPError(409, 'DISCONNECTED');
      touchConnection(connection);
      const restrictedRPC = restricted || (connection.viaRelay && connection.relayMode !== 'full');
      const { body, bytes: requestBytes } = await readJson(request, restrictedRPC && !relayImages ? Math.min(maxRequestBytes, RELAY_MAX_REQUEST_BYTES) : maxRequestBytes);
      if (!isRecord(body) || typeof body.id !== 'string' || !REQUEST_ID.test(body.id)
        || typeof body.method !== 'string' || !isRecord(body.params)) {
        throw new HTTPError(400, 'BAD_REQUEST');
      }
      const known = methods.has(body.method);
      if (known && answerLog) {
        answerContexts.set(response, {
          method: body.method, relay, requestBytes,
          record: answerLog.record, recordTraffic: answerLog.recordTraffic, started: Date.now(),
        });
      }
      if (connection.inFlight.has(body.id)) {
        reply(response, 200, {
          id: body.id, ok: false,
          error: { code: 'DUPLICATE_REQUEST', message: SAFE_ERRORS.DUPLICATE_REQUEST },
        });
        return;
      }
      if (!known) {
        reply(response, 200, {
          id: body.id, ok: false,
          error: { code: 'METHOD_NOT_ALLOWED', message: SAFE_ERRORS.METHOD_NOT_ALLOWED },
        });
        return;
      }
      // Only a recognized API name may be forwarded to the Relay log.
      response.setHeader('x-dudu-rpc', body.method);
      if (restrictedRPC && refusesRelayRPC(body.method, body.params, relayImages)) {
        reply(response, 200, {
          id: body.id, ok: false,
          error: { code: 'FORBIDDEN', message: SAFE_ERRORS.FORBIDDEN },
        });
        return;
      }
      if (connection.inFlight.size >= maxInflightPerClient) {
        throw new HTTPError(429, 'TOO_MANY_REQUESTS');
      }
      connection.inFlight.add(body.id);
      try {
        const watchGeneration = body.method === 'session.watch' ? connection.beginWatch() : undefined;
        const result = await dispatch(body.method, body.params, connection, { watchGeneration, ...(restrictedRPC ? { viaRelay: true } : {}) });
        if (!response.destroyed) reply(response, 200, { id: body.id, ok: true, result: result ?? {} });
      } catch (error) {
        if (!response.destroyed) {
          if (connection.closed) reply(response, 409, { id: body.id, ok: false, error: errorValue(new HTTPError(409, 'DISCONNECTED')) });
          else reply(response, 200, { id: body.id, ok: false, error: errorValue(error) });
        }
      } finally {
        connection.inFlight.delete(body.id);
      }
      return;
    }

    if ((!relay || relayPage) && typeof httpHandler === 'function'
      && await httpHandler(request, response)) return;
    if (response.writableEnded || response.destroyed) return;
    throw new HTTPError(404, 'NOT_FOUND');
  }

  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(port, host, resolve);
  });
  const addressInfo = server.address();
  const address = `http://${host.includes(':') ? `[${host}]` : host}:${addressInfo.port}`;
  return {
    server,
    address,
    port: addressInfo.port,
    /** Whether this phone's App is in front: it asked this computer for something within the last 45 seconds. */
    isLive(deviceId) {
      const connection = connections.get(deviceId);
      return Boolean(connection && !connection.closed && Date.now() - connection.touchedAt < LIVE_WINDOW_MS);
    },
    /** One event for every connected phone `accepts` (an app that did not declare what the event is for is never sent it: native-client.mjs). */
    broadcast(topic, params, accepts = () => true) {
      for (const connection of connections.values()) {
        if (!connection.closed && connection.authenticated && accepts(connection)) connection.sendEvent(topic, params);
      }
    },
    wakeBoardPolls() {
      for (const connection of connections.values()) {
        if (!connection.closed && understands(connection.client, BOARD_SYNC)) connection.wakeEvents();
      }
    },
    /**
     * The listener that only this computer hears (127.0.0.1, a port of the system's choosing), for what Relay's connection hands on. It is opened when Relay is switched on and
     * resolves to its port. Nothing else dials it, and it serves nothing but the phone's native API.
     */
    async startRelayListener() {
      if (closed) throw new Error('The native server is closed.');
      if (relayServer) return relayServer.address().port;
      const next = http.createServer(requestListener(true));
      await new Promise((resolve, reject) => {
        next.once('error', reject);
        next.listen(0, '127.0.0.1', resolve);
      });
      relayServer = next;
      return next.address().port;
    },
    relayPort: () => relayServer?.address()?.port,
    /** Switching Relay off: its listener is closed, and so are the phones that came through it. */
    async stopRelayListener() {
      const stopping = relayServer;
      relayServer = undefined;
      await Promise.all([...byToken.values()].filter((connection) => connection.viaRelay).map((connection) => closeConnection(connection)));
      if (!stopping) return;
      stopping.closeAllConnections?.();
      await new Promise((resolve) => stopping.close(() => resolve()));
    },
    async close() {
      if (closed) return;
      closed = true;
      onRevoke?.();
      await Promise.all([...byToken.values()].map((connection) => closeConnection(connection)));
      server.closeAllConnections?.();
      relayServer?.closeAllConnections?.();
      await Promise.all([
        new Promise((resolve, reject) => server.close((error) => error ? reject(error) : resolve())),
        new Promise((resolve) => (relayServer ? relayServer.close(() => resolve()) : resolve())),
      ]);
      await answerLog?.flush?.();
    },
  };
}
