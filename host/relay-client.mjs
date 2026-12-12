// The plugin's side of Relay (docs/relay.md, 「协议」 and 「流程」): this computer dials out to the Relay server, upgrades that connection to HTTP/2 in which Relay is the client and this
// computer the server, and answers the phone's requests that Relay sends down it. Every request is handed on to the plugin's own listener that only hears this computer (the one
// native-server.mjs `startRelayListener` opens, "text mode"); nothing else is ever dialled, and the address of Relay is never shown anywhere.
//
// The connection is kept for as long as the switch is on. When it cannot be made or drops, for whatever reason, it is tried again for ever with the waits of relay-backoff.mjs: there is no
// "failed", only `connecting` until it is `connected`.

import { Buffer } from 'node:buffer';
import { execFile } from 'node:child_process';
import { createHash, createPrivateKey, createPublicKey, generateKeyPairSync, randomBytes, sign } from 'node:crypto';
import { mkdir, readFile, rename, writeFile } from 'node:fs/promises';
import http from 'node:http';
import http2 from 'node:http2';
import https from 'node:https';
import { networkInterfaces } from 'node:os';
import { join } from 'node:path';
import { pipeline } from 'node:stream';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { failuresAfter, relayDelay } from './relay-backoff.mjs';

/** The Relay of the project. Written here and in the apps; a different one can only be named in `relay.json` (`server`), which nothing in the interface offers. */
export const RELAY_SERVER = 'https://dudu-relay.nature-lang.cn';
export const RELAY_HOST_ID = /^[a-z2-7]{16}$/u;

const execHelper = promisify(execFile);
const CHALLENGE = /^[A-Za-z0-9_-]{54}$/u;

// Official packages carry one executable per native platform. It only accepts the configured
// origin, a public key and a fixed-size challenge. Its output is good for this enrollment only.
export async function releaseProof(origin, publicKey, challenge) {
  const name = process.platform + '-' + process.arch + (process.platform === 'win32' ? '.exe' : '');
  const helper = fileURLToPath(new URL('./relay-enrollment/' + name, import.meta.url));
  const { stdout } = await execHelper(helper, [origin, publicKey.toString('base64url'), challenge], {
    timeout: 5000, maxBuffer: 512, windowsHide: true, encoding: 'utf8',
  });
  const proof = /^([A-Za-z0-9][A-Za-z0-9._-]{0,63}) ([A-Za-z0-9_-]{43})$/u.exec(stdout.trim());
  if (!proof) throw new Error('Invalid Relay enrollment helper response.');
  return { batch: proof[1], proof: proof[2] };
}

const HANDSHAKE_MS = 20_000;
const WATCH_MS = 10_000;
// Relay pings every 15 seconds; a connection that has heard nothing for this long is gone, whatever the socket says.
const SILENCE_MS = 60_000;
// The same list as Relay's, a second time (docs/relay.md, 「流程」): the only thing this computer ever hands on is the phone's native API.
const ALLOWED_PATH = /^\/api\/v1\/[A-Za-z0-9_\-./]*(?:\?[^\s#]*)?$/u;
const SESSION_OPTIONS = Object.freeze({ settings: { maxConcurrentStreams: 128, initialWindowSize: 1 << 20 }, maxSessionMemory: 32 });
const HOP_BY_HOP = new Set(['connection', 'keep-alive', 'proxy-connection', 'transfer-encoding', 'upgrade', 'te', 'trailer']);
const loopback = new http.Agent({ keepAlive: true, maxSockets: 128, keepAliveMsecs: 15_000 });

const ALPHABET = 'abcdefghijklmnopqrstuvwxyz234567';

/** RFC 4648 base32, lower case, no padding. */
export function base32(bytes) {
  let bits = 0;
  let value = 0;
  let out = '';
  for (const byte of bytes) {
    value = ((value << 8) | byte) & 0xffff;
    bits += 8;
    while (bits >= 5) {
      out += ALPHABET[(value >>> (bits - 5)) & 31];
      bits -= 5;
    }
  }
  if (bits > 0) out += ALPHABET[(value << (5 - bits)) & 31];
  return out;
}

/** The first 16 characters of the base32 of the SHA-256 of the raw 32-byte Ed25519 public key. */
export const hostIdOf = (publicKey) => base32(createHash('sha256').update(publicKey).digest()).slice(0, 16);

/** This computer's key for Relay, kept in `<folder>/relay-host.json` (mode 600). A lost key is a new computer: a new `hostId`, and the phones pair again. */
export async function loadRelayIdentity(folder) {
  const path = join(folder, 'relay-host.json');
  let text;
  try { text = await readFile(path, 'utf8'); }
  catch (error) { if (error?.code !== 'ENOENT') throw error; }
  let privateKey;
  if (text !== undefined) {
    // A file that cannot be read as a key is no key: a new one is made (the phones pair again), but a disk that cannot be read at all is an error.
    try {
      const stored = JSON.parse(text);
      if (stored?.version === 1 && typeof stored.privateKey === 'string') {
        privateKey = createPrivateKey({ key: Buffer.from(stored.privateKey, 'base64url'), format: 'der', type: 'pkcs8' });
      }
    } catch { privateKey = undefined; }
  }
  if (!privateKey || privateKey.asymmetricKeyType !== 'ed25519') {
    privateKey = generateKeyPairSync('ed25519').privateKey;
    await mkdir(folder, { recursive: true, mode: 0o700 });
    const temporary = `${path}.${randomBytes(6).toString('hex')}.tmp`;
    await writeFile(temporary, JSON.stringify({ version: 1, privateKey: privateKey.export({ format: 'der', type: 'pkcs8' }).toString('base64url') }), { mode: 0o600, flag: 'wx' });
    await rename(temporary, path);
  }
  const publicKey = Buffer.from(createPublicKey(privateKey).export({ format: 'jwk' }).x, 'base64url');
  return { privateKey, publicKey, hostId: hostIdOf(publicKey) };
}

/** The `Authorization` header of the connection request: an Ed25519 signature over the method, the path, the time and a random id (docs/relay.md, 「协议」). */
export function relayAuthorization(identity, { now = Date.now, random = randomBytes, challenge } = {}) {
  const ts = Math.floor(now() / 1000);
  const id = challenge ? 'enroll.' + challenge : random(16).toString('base64url');
  const signature = sign(null, Buffer.from(`dudu-relay-v1\nPOST\n/v1/tunnel\n${ts}\n${id}`, 'utf8'), identity.privateKey).toString('base64url');
  return `Dudu-Relay v=1,pub=${identity.publicKey.toString('base64url')},ts=${ts},id=${id},sig=${signature}`;
}

/** `<folder>/relay.json`: `{ enabled }` and, for a different Relay, `{ server }`. Anything unreadable is "off". */
export async function readRelaySettings(folder) {
  try {
    const value = JSON.parse(await readFile(join(folder, 'relay.json'), 'utf8'));
    return {
      enabled: value?.enabled === true,
      ...(typeof value?.server === 'string' && value.server ? { server: value.server } : {}),
    };
  } catch { return { enabled: false }; }
}

export async function writeRelaySettings(folder, settings) {
  await mkdir(folder, { recursive: true, mode: 0o700 });
  const path = join(folder, 'relay.json');
  const temporary = `${path}.${randomBytes(6).toString('hex')}.tmp`;
  await writeFile(temporary, JSON.stringify({ enabled: settings.enabled === true, ...(settings.server ? { server: settings.server } : {}) }), { mode: 0o600, flag: 'wx' });
  await rename(temporary, path);
}

/** A server address that may be dialled: https, or http only on this computer (tests). */
export function relayServerUrl(value) {
  const url = new URL(value);
  const local = ['localhost', '127.0.0.1', '[::1]'].includes(url.hostname);
  if (!(url.protocol === 'https:' || (url.protocol === 'http:' && local)) || url.username || url.password) throw new Error('Invalid Relay server.');
  return url;
}

const stripped = (headers, drop) => {
  const out = {};
  for (const [name, value] of Object.entries(headers)) {
    if (name.startsWith(':') || HOP_BY_HOP.has(name) || drop(name)) continue;
    out[name] = value;
  }
  return out;
};

/**
 * `forwardPort()` is the port of the plugin's listener that only hears this computer (undefined while it is not open). `onChange(status)` hears `off`, `connecting` and `connected`.
 * The clock and the timers can be given so that a test needs no waiting.
 */
// The networks that a virtual machine, a container or the system itself builds on this computer (macOS `bridge100` of a VM or of Internet Sharing, Docker's and libvirt's bridges, AWDL, ...):
// none of them is the way out, and they appear and disappear while the way out stays the same.
const HOST_ONLY_INTERFACE = /^(?:bridge|vmnet|vmenet|docker|br-|veth|virbr|vboxnet|awdl|llw|anpi)/iu;

/**
 * The addresses of this computer that say something about its way to the Internet, as sorted `interface:address` items: a change in them is "moved to another network" (`tick`, below).
 * Left out are the interfaces of host-only networks (`HOST_ONLY_INTERFACE`) and the addresses that only reach the local link or the machine itself: IPv6 link-local (fe80::/10), IPv6 unique-local
 * (fc00::/7, what the tunnels of the system's own services use, such as the one to a plugged-in iPhone) and IPv4 link-local (169.254.0.0/16). Until 2026-12-10 every address but fe80:: counted, and each time
 * an iPhone's tunnel or a container's network came or went the tunnel to Relay was closed and opened again, 9 to 19 seconds long, as many times as that link flapped.
 */
export function networkSignature(interfaces) {
  const local = (address) => {
    const text = String(address).toLowerCase();
    if (text.includes(':')) {
      const first = Number.parseInt(text.split(':', 1)[0] || '0', 16);
      return (first & 0xffc0) === 0xfe80 || (first & 0xfe00) === 0xfc00;
    }
    return text.startsWith('169.254.');
  };
  return JSON.stringify(Object.entries(interfaces)
    .filter(([name]) => !HOST_ONLY_INTERFACE.test(name))
    .flatMap(([name, list]) => (list ?? []).filter((item) => !item.internal && !local(item.address)).map((item) => `${name}:${item.address}`)).sort());
}

export function createRelayClient({
  folder, server = RELAY_SERVER, forwardPort, onChange = () => {}, log = () => {},
  proveEnrollment = releaseProof, now = Date.now, random = Math.random, setTimer = setTimeout, clearTimer = clearTimeout, watch = true,
}) {
  const target = relayServerUrl(server);
  let identityPromise;
  let hostId;
  function identity() {
    identityPromise ??= loadRelayIdentity(folder).then((key) => {
      hostId = key.hostId;
      return key;
    }, (error) => {
      identityPromise = undefined;
      throw error;
    });
    return identityPromise;
  }

  let status = 'off';
  let enabled = false;
  let failures = 0;
  let retry;
  let current;
  let watcher;
  let lastTick = 0;
  // Named apart from the module's `networkSignature()`: a local of the same name would hide it and `signature()` below would call a string.
  let lastNetwork = '';

  const setStatus = (next) => {
    if (status === next) return;
    status = next;
    try { onChange(next); } catch { /* the listener's trouble */ }
  };

  const signature = () => networkSignature(networkInterfaces());

  function forward(stream, headers, mode) {
    const reply = (code, name) => {
      if (stream.destroyed || stream.headersSent) return;
      const body = Buffer.from(JSON.stringify({ ok: false, error: { code: name, message: 'Not available.' } }));
      stream.respond({ ':status': code, 'content-type': 'application/json; charset=utf-8', 'content-length': String(body.length), 'cache-control': 'no-store' });
      stream.end(body);
    };
    const path = String(headers[':path'] ?? '');
    const pathname = path.split('?', 1)[0];
    const page = mode === 'full' && (pathname === '/web/open' || pathname.startsWith('/ui/'));
    const cleanPage = page && !/[\\\s#]/u.test(path) && !/%(?:2e|2f|5c)/iu.test(pathname)
      && !pathname.split('/').some((part) => part === '.' || part === '..');
    if (!cleanPage && (!ALLOWED_PATH.test(path) || path.includes('..'))) { stream.resume(); reply(404, 'NOT_FOUND'); return; }
    const port = forwardPort?.();
    if (!port) { stream.resume(); reply(503, 'UPSTREAM_UNAVAILABLE'); return; }
    let done = false;
    const upstream = http.request({
      host: '127.0.0.1', port, method: String(headers[':method'] ?? 'GET'), path, agent: loopback,
      headers: {
        ...stripped(headers, (name) => name === 'host' || name === 'expect' || name.startsWith('x-forwarded-') || name.startsWith('x-dudu-relay')),
        host: page ? `${hostId}.${target.host}` : `127.0.0.1:${port}`,
        // Use the Relay's upgrade response for this tunnel only. Never accept a phone's mode header.
        ...(['full', 'images'].includes(mode) ? { 'x-dudu-relay-mode': mode } : {}),
      },
    });
    upstream.on('response', (response) => {
      response.on('end', () => { done = true; });
      if (stream.destroyed) { response.resume(); return; }
      try { stream.respond({ ':status': response.statusCode, ...stripped(response.headers, () => false) }); } catch { response.resume(); return; }
      pipeline(response, stream, () => {});
    });
    upstream.on('error', () => {
      if (!stream.headersSent) reply(502, 'UPSTREAM_UNAVAILABLE');
      else if (!stream.destroyed) stream.close(http2.constants.NGHTTP2_CANCEL);
    });
    // The phone gave up (Relay cancels the stream): the request on this computer is cancelled too, which is what stops a transfer or a long poll there.
    stream.on('close', () => { if (!done && !upstream.destroyed) upstream.destroy(); });
    pipeline(stream, upstream, () => {});
  }

  function serve(socket, mode) {
    if (typeof http2.performServerHandshake !== 'function') throw new Error('This Node.js cannot serve HTTP/2 on an existing connection.');
    const session = http2.performServerHandshake(socket, SESSION_OPTIONS);
    session.on('stream', (stream, headers) => forward(stream, headers, mode));
    return session;
  }

  function end(attempt) {
    if (attempt.over) return;
    attempt.over = true;
    attempt.request?.destroy();
    attempt.session?.destroy();
    attempt.socket?.destroy();
    if (current !== attempt) return;
    current = undefined;
    if (!enabled) return;
    setStatus('connecting');
    failures = failuresAfter(failures, attempt.connectedAt ? now() - attempt.connectedAt : 0);
    schedule();
  }

  function schedule() {
    clearTimer(retry);
    retry = setTimer(() => { retry = undefined; void connect(); }, relayDelay(failures, random));
    retry.unref?.();
    failures += 1;
  }

  async function connect() {
    if (!enabled || current) return;
    const attempt = { over: false, connectedAt: 0, lastSeen: now() };
    current = attempt;
    setStatus('connecting');
    let id;
    try { id = await identity(); }
    catch (error) { log('identity', error); end(attempt); return; }
    if (!attempt.over) await handshake(attempt, id);
  }

  async function handshake(attempt, id, challenge) {
    try {
      const headers = { Connection: 'Upgrade', Upgrade: 'dudu-tunnel', 'Content-Length': '0' };
      if (challenge) {
        const release = await proveEnrollment(target.origin, id.publicKey, challenge);
        if (attempt.over) return;
        headers['X-Dudu-Relay-Batch'] = release.batch;
        headers['X-Dudu-Relay-Proof'] = release.proof;
      }
      headers.Authorization = relayAuthorization(id, { now, challenge });
      const request = (target.protocol === 'https:' ? https : http).request({
        protocol: target.protocol, hostname: target.hostname, port: target.port || undefined, path: '/v1/tunnel', method: 'POST', agent: false,
        headers,
      });
      attempt.request = request;
      request.setTimeout(HANDSHAKE_MS, () => request.destroy(new Error('timeout')));
      request.on('upgrade', (response, socket, head) => {
        if (attempt.over || response.headers['x-dudu-relay-host'] !== id.hostId) { socket.destroy(); end(attempt); return; }
        attempt.socket = socket;
        socket.setTimeout(0);
        socket.setKeepAlive(true, 20_000);
        socket.setNoDelay(true);
        if (head?.length) socket.unshift(head);
        let session;
        try { session = serve(socket, response.headers['x-dudu-relay-mode']); }
        catch (error) { log('serve', error); end(attempt); return; }
        attempt.session = session;
        attempt.lastSeen = now();
        attempt.connectedAt = now();
        session.on('ping', () => { attempt.lastSeen = now(); });
        session.on('stream', () => { attempt.lastSeen = now(); });
        session.on('close', () => end(attempt));
        session.on('error', () => end(attempt));
        socket.on('close', () => end(attempt));
        socket.on('error', () => end(attempt));
        setStatus('connected');
      });
      request.on('response', (response) => {
        response.resume();
        const nonce = response.headers['x-dudu-relay-challenge'];
        if (!attempt.over && !challenge && response.statusCode === 401 && typeof nonce === 'string' && CHALLENGE.test(nonce)) {
          attempt.request = undefined;
          void handshake(attempt, id, nonce);
        } else {
          end(attempt);
        }
      });
      request.on('error', () => { if (attempt.request === request) end(attempt); });
      request.end();
    } catch (error) {
      // execFile errors include their argv. Keep enrollment challenges out of diagnostics.
      if (!challenge) log('connect', error);
      end(attempt);
    }
  }

  function tick() {
    const time = now();
    const slept = lastTick && time - lastTick > 4 * WATCH_MS;
    lastTick = time;
    const changed = signature();
    const moved = lastNetwork && changed !== lastNetwork;
    lastNetwork = changed;
    // Anything Relay sent (its pings, a window update, a request) counts as a sign of life, whichever way the HTTP/2 session reports it.
    if (current?.socket && current.socket.bytesRead !== current.read) { current.read = current.socket.bytesRead; current.lastSeen = time; }
    if (current?.session && time - current.lastSeen > SILENCE_MS) end(current);
    // The computer woke up, or moved to another network: what is held may be dead and what is waited for need not be waited for.
    else if (slept || moved) nudge();
  }

  function nudge() {
    if (!enabled) return;
    clearTimer(retry);
    retry = undefined;
    failures = 0;
    if (current) { const attempt = current; end(attempt); clearTimer(retry); retry = undefined; failures = 0; }
    void connect();
  }

  function stop() {
    if (!enabled) { setStatus('off'); return; }
    enabled = false;
    clearTimer(retry);
    retry = undefined;
    clearInterval(watcher);
    watcher = undefined;
    const attempt = current;
    current = undefined;
    if (attempt) { attempt.over = true; attempt.request?.destroy(); attempt.session?.destroy(); attempt.socket?.destroy(); }
    setStatus('off');
  }

  return {
    /** The key is made on first use; its `hostId` is what the pairing link carries. */
    async ready() { return (await identity()).hostId; },
    hostId: () => hostId,
    status: () => status,
    view: () => ({ enabled, status }),
    start() {
      if (enabled) return;
      enabled = true;
      failures = 0;
      setStatus('connecting');
      if (watch) {
        lastTick = now();
        lastNetwork = signature();
        watcher = setInterval(tick, WATCH_MS);
        watcher.unref?.();
      }
      void connect();
    },
    stop,
    nudge,
    close: stop,
  };
}
