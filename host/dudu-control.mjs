import { Buffer } from 'node:buffer';
import { hostname } from 'node:os';
import { randomBytes, randomUUID } from 'node:crypto';
import { mkdir, readFile, rename, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { createNativeBridge } from './native-bridge.mjs';
import { createNavigationStore } from './native-navigation.mjs';
import { createNativeServer, localAddress, probeNativeAddress, equalProof } from './native-server.mjs';
import { connectionAddress, connectionKind, createPairingStore } from './pairing-devices.mjs';
import { renderPairingSvg } from './qr.mjs';
import { createWebPageHttp } from './web-page-http.mjs';
import { createNativeNotifications } from './native-notifications.mjs';
import { createAnswerLog } from './answer-log.mjs';
import { createBoardChanges, pushesDirectly, pushesThroughRelay, RELAY_BOARD_GAP_MS } from './native-board-changes.mjs';
import { BOARD_FIELDS, BOARD_MESSAGES, BOARD_SYNC } from './native-board-sync.mjs';
import { COMPACT_TOOL_REFERENCES, CONVERSATION_SYNC } from './native-conversation-sync.mjs';
import { createNativeListUpdates } from './native-list-updates.mjs';
import { CONFIG_VERSION } from './native-config.mjs';
import { isIntakeSession } from './assistant/home/intake-session.mjs';
import { createBoardWake } from './native-board-wake.mjs';
import { createWakeLog } from './wake-log.mjs';
import { understands } from './native-client.mjs';
import { RELAY_SERVER, createRelayClient, readRelaySettings, relayServerUrl, writeRelaySettings } from './relay-client.mjs';

const MAX_ADDRESSES = 32;
const DEFAULT_PORT = 3170;
const SESSION_LIST_WRITES = new Set(['session.create', 'session.rename', 'session.archive', 'session.unarchive', 'session.pin', 'workspace.rename', 'workspace.delete']);
// Room for the shapes of every icon and a few small pictures of the ones the browser had to draw.
const MAX_NAVIGATION_BYTES = 512 * 1024;

export async function createDuduControl({
  folder,
  rpc,
  pages,
  conversationReads,
  fileTransfers,
  questionBridge,
  codexSpeed,
  sessionActivity,
  acknowledgeRead,
  sessionSearch,
  assistantConversation,
  assistant,
  board,
  duduPages,
  // The providers' foreground watch (`backgroundOnly`, `onChange`): a harness turn open only for its background work.
  foreground,
  // The agent switches of a conversation (`requestHandoff`, `onChange`; providers/handoff/store.mjs), for the strip above the message that carried one.
  handoffs,
  // `(sessionId) -> { from, to } | null`: another agent is chosen and no message has carried it yet (the Desktop's 待交接; providers/handoff/native-handoff.mjs pendingOf).
  pendingHandoff,
  // The projections of a session that is not loaded, without opening its log (dsh-resting-projections.mjs), for the list of sub-agents.
  restingProjections,
  // How a message from the phone goes in, queued or steered (`modeOf(sessionId)`, native-submit-mode.mjs).
  submission,
  collectorNotifications,
  collectorNotificationsEnabled,
  subscribeInbox,
  runRequest,
  dispatch: injectedDispatch,
  port = DEFAULT_PORT,
  host = '0.0.0.0',
  resolveLanAddress = localAddress,
  probeAddress = probeNativeAddress,
  nativeServerFactory = createNativeServer,
  createRelay = createRelayClient,
  legacyKeyPath = join(folder, 'pairing-key'),
}) {
  await mkdir(folder, { recursive: true, mode: 0o700 });
  const settingsPath = join(folder, 'settings.json');
  let stored;
  try { stored = JSON.parse(await readFile(settingsPath, 'utf8')); }
  catch (error) { if (error.code !== 'ENOENT') throw error; }
  if (stored !== undefined && (!stored || typeof stored !== 'object' || Array.isArray(stored))) {
    throw new Error('配置格式不正确。');
  }

  const validate = (value) => {
    if (!value || typeof value !== 'object') throw new Error('配置格式不正确。');
    const name = String(value.name ?? '').trim();
    if (!name || name.length > 80) throw new Error('电脑名称请填写 1 至 80 个字符。');
    if (!Array.isArray(value.addresses) || value.addresses.length > MAX_ADDRESSES) {
      throw new Error(`连接地址最多添加 ${MAX_ADDRESSES} 个。`);
    }
    const automatic = lanAddress();
    const addresses = [];
    const addressKinds = {};
    for (const address of value.addresses) {
      if (typeof address !== 'string') throw new Error('连接地址格式不正确。');
      if (!address.trim()) continue;
      const normalized = connectionAddress(address);
      if (normalized !== automatic && !addresses.includes(normalized)) {
        addresses.push(normalized);
        const kind = value.addressKinds?.[address] ?? value.addressKinds?.[normalized];
        if (kind !== undefined && !['lan', 'public'].includes(kind)) throw new Error('配置格式不正确。');
        if (kind && kind !== connectionKind(normalized)) addressKinds[normalized] = kind;
      }
    }
    if (addresses.length >= MAX_ADDRESSES) throw new Error(`连接地址最多添加 ${MAX_ADDRESSES} 个。`);
    return { name, addresses, ...(Object.keys(addressKinds).length ? { addressKinds } : {}) };
  };

  const lanAddress = () => connectionAddress(`http://${resolveLanAddress()}:${server.port}`);
  // "The board changed", told to the phones that declared `board.push` as soon as it does, instead of waiting for their next poll (native-board-changes.mjs).
  const boardChanges = createBoardChanges({
    shown: (sessionId) => !isIntakeSession(sessionId),
    invalidate: () => bridge?.boardSync?.changed(),
    send: (revision) => {
      bridge?.invalidateSessionRows();
      server.broadcast?.('board.changed', { revision }, pushesDirectly);
      boardWake.changed();
    },
  });
  // The same, in the slower rhythm of the phones that come through Relay (`RELAY_BOARD_GAP_MS`).
  const relayBoardChanges = createBoardChanges({
    shown: (sessionId) => !isIntakeSession(sessionId),
    minGapMs: RELAY_BOARD_GAP_MS,
    send: (revision) => { server.broadcast?.('board.changed', { revision }, pushesThroughRelay); },
  });
  const inboxChanges = createBoardChanges({
    send: (revision) => server.broadcast?.('inbox.changed', { revision }, (connection) => understands(connection.client, 'lists.push')),
  });
  const sessionsChanges = createBoardChanges({
    send: (revision) => server.broadcast?.('sessions.changed', { revision }, (connection) => understands(connection.client, 'lists.push')),
  });
  // And to a phone that is away, one silent push from Apple that wakes its App for a few seconds to read the board and write it down (native-board-wake.mjs). Only a phone that declared
  // `board.wake` is sent it, so App Store build 143 is sent nothing; what Apple answered, and when, goes to `diagnostics/wake.jsonl`.
  const wakeLog = createWakeLog(folder);
  const boardWake = createBoardWake({
    candidates: () => (devices?.list() ?? []).filter((device) => understands(device.client, 'board.wake')).map((device) => device.id),
    isAway: (deviceId) => server?.isLive?.(deviceId) !== true,
    wake: async (deviceId) => {
      const result = await notifications?.wake(deviceId);
      if (result) wakeLog.record({ kind: 'wake', device: deviceId, status: result.status, reason: result.reason });
    },
    notice: async (deviceId, event) => {
      const result = await notifications?.notice(deviceId, event);
      if (result) wakeLog.record({ kind: 'notice', device: deviceId, status: result.status, reason: result.reason });
    },
  });
  // A phone that keeps its own connection open in the background (the Android app's foreground service, as OpenClaw's app does; owner, 2026-11-22: 「就按 openclaw 的方式做」) is told on that
  // connection what the iPhone is pushed by Apple: one `notification` event with the same title and words (`apns.mjs`). Only an app that declared `notifications.events` is sent it.
  const stopNotificationEvents = collectorNotifications?.subscribe?.((event) => {
    server?.broadcast?.('notification', {
      kind: 'collector', collectorId: String(event?.collector ?? ''),
      title: String(event?.title ?? '').slice(0, 200), body: String(event?.body ?? '').slice(0, 2000),
    }, (connection) => understands(connection.client, 'notifications.events'));
  }) ?? (() => {});
  let legacySecureCookie = false;
  if (stored && !Object.hasOwn(stored, 'addresses')) {
    if (!['lan', 'public'].includes(stored.mode)) throw new Error('配置格式不正确。');
    legacySecureCookie = stored.mode === 'public';
  }
  const devices = await createPairingStore({ folder, legacySecureCookie, legacyKeyPath });
  // Relay (docs/relay.md): off until the owner switches it on in 手机控制. Its server is the project's, written in the plugin and the apps; `relay.json` (`server`) can name another, which nothing in the
  // interface offers and which only an app built for it understands.
  const relaySettings = await readRelaySettings(folder);
  let relayEnabled = relaySettings.enabled;
  let relayAddress = RELAY_SERVER;
  for (const candidate of [process.env.DUDU_RELAY_SERVER, relaySettings.server]) {
    if (!candidate) continue;
    try { relayServerUrl(candidate); relayAddress = candidate; break; } catch { /* not a server that may be dialled */ }
  }
  let server;
  const relayClient = createRelay({ folder, server: relayAddress, forwardPort: () => server?.relayPort?.(), log: (what, error) => console.warn(`[dudu] Relay ${what}: ${error?.message ?? error}`) });
  const navigation = await createNavigationStore({ folder });
  let notifications;
  let bridge;
  let httpPages;
  let dispatch;
  let settings = { name: hostname().slice(0, 80) || 'DSH', addresses: [] };
  try {
    notifications = await createNativeNotifications({
      folder, devices, source: collectorNotifications, enabled: collectorNotificationsEnabled,
    });
    bridge = injectedDispatch ? undefined : createNativeBridge({
      rpc, pages, navigation, conversationReads, fileTransfers, questionBridge, codexSpeed, sessionActivity, acknowledgeRead,
      sessionSearch, assistantConversation, assistant, board, duduPages, notifications, foreground, submission, handoffs, pendingHandoff, restingProjections,
      boardJournalFolder: folder,
      onBoardUpdate: () => server?.wakeBoardPolls?.(),
    });
    const read = injectedDispatch ?? bridge.dispatch;
    const listUpdates = createNativeListUpdates(read);
    dispatch = async (method, params, connection, context) => {
      const result = await read(method, params, connection, context);
      listUpdates.record(connection, method, params, result);
      if (SESSION_LIST_WRITES.has(method)) {
        sessionsChanges.changed();
        if (method === 'session.pin') {
          boardChanges.changed();
          relayBoardChanges.changed();
        }
      }
      return result;
    };
    httpPages = typeof pages?.openHttp === 'function'
      ? createWebPageHttp({ pages, pairingStore: devices, duduPages }) : undefined;
    server = await nativeServerFactory({
      host,
      port,
      computer: () => ({ id: devices.id, name: settings.name, addresses: connectionRoutes() }),
      pairingStore: devices,
      dispatch,
      uploadFile: bridge?.uploadFile,
      openVideo: bridge?.openVideo,
      prepareVideo: bridge?.prepareVideo,
      onDisconnect: bridge?.closeConnection,
      prepareEvents: listUpdates.events,
      readBoardUpdate: bridge?.boardSync?.poll,
      httpHandler: httpPages?.handle,
      runRequest,
      relayInfo,
      answerLog: createAnswerLog(folder),
      capabilities: bridge ? ['web.pages', ...(httpPages ? ['web.http'] : []), 'lists.push', CONVERSATION_SYNC, COMPACT_TOOL_REFERENCES,
        ...(bridge.boardSync ? [BOARD_SYNC, BOARD_MESSAGES, BOARD_FIELDS] : []), ...(typeof board?.issues === 'function' ? [CONFIG_VERSION] : [])] : [],
    });
  } catch (error) {
    bridge?.boardSync?.close();
    await httpPages?.close();
    await notifications?.close();
    await devices.close();
    throw error;
  }

  try {
    if (!stored) {
      settings = validate({ name: hostname().slice(0, 80) || 'DSH', addresses: [] });
    } else if (Object.hasOwn(stored, 'addresses')) {
      settings = validate(stored);
    } else {
      const addresses = [];
      if (typeof stored.publicUrl === 'string' && stored.publicUrl.trim()) {
        addresses.push(connectionAddress(stored.publicUrl));
      }
      settings = validate({ name: stored.name ?? hostname(), addresses });
    }
  } catch (error) {
    bridge?.boardSync?.close();
    await httpPages?.close();
    await notifications.close();
    await server.close();
    await devices.close();
    throw error;
  }

  let saving = Promise.resolve();
  const persistSettings = async (next) => {
    const temporary = `${settingsPath}.${randomUUID()}.tmp`;
    await writeFile(temporary, JSON.stringify(next), { mode: 0o600, flag: 'wx' });
    await rename(temporary, settingsPath);
  };
  if (JSON.stringify(stored) !== JSON.stringify(settings)) {
    try { await persistSettings(settings); }
    catch (error) {
      bridge?.boardSync?.close();
      await httpPages?.close();
      await notifications.close();
      await server.close();
      await devices.close();
      throw error;
    }
  }

  function connectionRoutes(config = settings) {
    const automatic = lanAddress();
    return [
      { kind: 'lan', url: automatic },
      ...config.addresses.filter((address) => address !== automatic)
        .map((url) => ({ kind: config.addressKinds?.[url] ?? connectionKind(url), url })),
    ];
  }
  function relayInfo() {
    if (!relayEnabled) return null;
    const hostId = relayClient.hostId();
    return hostId ? { hostId } : undefined;
  }
  const relayView = () => ({ enabled: relayEnabled, status: relayEnabled ? relayClient.status() : 'off', ...relayInfo() });
  const broadcastRoutes = () => {
    const relayRoute = relayInfo();
    server.broadcast(
      'routes.changed',
      {
        addresses: connectionRoutes(),
        ...(relayRoute?.hostId ? { relay: relayRoute } : {}),
        ...(relayRoute !== undefined ? { relayEnabled: Boolean(relayRoute?.hostId) } : {}),
      },
      (connection) => understands(connection.client, 'relay'),
    );
  };
  let relaying = Promise.resolve();
  /** Switch Relay on or off (the switch of 手机控制, and `phone/relay` for Dudu): one at a time, remembered in `relay.json`. */
  const setRelay = (enabled) => {
    const operation = relaying.then(async () => {
      if (typeof enabled !== 'boolean') throw new Error('配置格式不正确。');
      if (enabled === relayEnabled) return state();
      try {
        if (enabled) {
          await server.startRelayListener();
          await relayClient.ready();
          await writeRelaySettings(folder, { enabled: true, ...(relaySettings.server ? { server: relaySettings.server } : {}) });
          relayEnabled = true;
          relayClient.start();
        } else {
          relayEnabled = false;
          relayClient.stop();
          await server.stopRelayListener();
          await writeRelaySettings(folder, { enabled: false, ...(relaySettings.server ? { server: relaySettings.server } : {}) });
        }
        broadcastRoutes();
      } catch (error) {
        console.warn(`[dudu] Relay could not be switched ${enabled ? 'on' : 'off'}: ${error?.message ?? error}`);
        throw new Error('配置暂时无法保存，请稍后重试。');
      }
      return state();
    });
    relaying = operation.catch(() => {});
    return operation;
  };
  const state = () => {
    const automatic = lanAddress();
    return {
      ...settings,
      addresses: [automatic, ...settings.addresses.filter((address) => address !== automatic)],
      lanAddress: automatic,
      routes: connectionRoutes(),
      port: server.port,
      devices: devices.list(),
      relay: relayView(),
    };
  };
  const save = (value) => {
    const next = validate(value);
    const operation = saving.then(async () => {
      await persistSettings(next);
      settings = next;
      broadcastRoutes();
      return state();
    });
    saving = operation.catch(() => {});
    return operation;
  };

  if (relayEnabled) {
    // It was on at the last run: connect again. A failure here only means Relay is not up yet (it is tried again, relay-client.mjs); it never stops the phone control from starting.
    relaying = (async () => {
      try { await server.startRelayListener(); await relayClient.ready(); relayClient.start(); broadcastRoutes(); }
      catch (error) { console.warn(`[dudu] Relay could not be started: ${error?.message ?? error}`); }
    })();
  }

  const stopInboxChanges = subscribeInbox?.(inboxChanges.changed);
  function configChanged() {
    bridge?.boardSync?.changed();
    server.broadcast?.('config.changed', {}, (connection) => understands(connection.client, CONFIG_VERSION));
  }
  return {
    server,
    devices,
    navigation,
    state,
    save,
    setRelay,
    boardChanged: () => { boardChanges.changed(); relayBoardChanges.changed(); },
    configChanged,
    boardSessionChanged: (id, attention) => { boardChanges.sessionChanged(id, attention); relayBoardChanges.sessionChanged(id, attention); },
    /** A reply or a question nobody has read: told to the phones that are away, as a notice that also wakes their App (native-board-announce.mjs). */
    announce: (event) => boardWake.announce(event),
    async generate(value) {
      const next = validate(value);
      const address = value.address === undefined ? lanAddress() : connectionAddress(value.address);
      if (value.address !== undefined) {
        if (address !== lanAddress() && !next.addresses.includes(address)) throw new Error('请选择已添加的连接地址。');
        const nonce = randomBytes(24).toString('base64url');
        const expected = devices.proof(nonce);
        let received;
        try {
          received = await probeAddress(address, nonce, { expectedProof: expected, pairingStore: devices });
        } catch {
          throw new Error('连接地址未连接到这台电脑，请检查地址、TLS 证书和网络配置。');
        }
        if (!equalProof(expected, received)) {
          throw new Error('连接地址未连接到这台电脑，请检查地址、TLS 证书和网络配置。');
        }
      }
      await save(next);
      const routes = connectionRoutes(next);
      let relayHostId;
      if (relayEnabled) { try { relayHostId = await relayClient.ready(); } catch { /* no key: the link is made without Relay */ } }
      const code = await devices.issue({ address, addresses: routes, name: next.name, relay: relayHostId });
      // The page is told that Relay is part of the code, never its address: a route with no `url`.
      return { ...code, svg: renderPairingSvg(code.url), name: next.name, addresses: [...routes, ...(relayHostId ? [{ kind: 'relay' }] : [])] };
    },
    async handle(action, request) {
      try {
        if (action === 'state') {
          return Response.json(state(), { headers: { 'cache-control': 'no-store' } });
        }
        if (action === 'nav') {
          // DSH's own client reports what its sidebar, tabs and settings contain.
          const raw = await request.text();
          if (Buffer.byteLength(raw, 'utf8') > MAX_NAVIGATION_BYTES) throw new Error('导航数据过大。');
          return Response.json(
            { changed: await navigation.ingest(JSON.parse(raw)) },
            { headers: { 'cache-control': 'no-store' } },
          );
        }
        const body = await request.json();
        if (action === 'save') {
          return Response.json(await save(body), { headers: { 'cache-control': 'no-store' } });
        }
        if (action === 'generate') {
          return Response.json(await this.generate(body), {
            headers: { 'cache-control': 'no-store', 'referrer-policy': 'no-referrer' },
          });
        }
        if (action === 'relay') {
          return Response.json(await setRelay(body?.enabled), { headers: { 'cache-control': 'no-store' } });
        }
        if (action === 'revoke') {
          if (typeof body.id !== 'string') throw new Error('请选择要撤销的设备。');
          await devices.revoke(body.id);
          return Response.json(state(), { headers: { 'cache-control': 'no-store' } });
        }
        return new Response('Not found', { status: 404 });
      } catch (error) {
        const message = error instanceof SyntaxError ? '配置格式不正确。'
          : error?.code ? '配置暂时无法保存，请稍后重试。' : error.message;
        return Response.json({ error: message }, { status: 400, headers: { 'cache-control': 'no-store' } });
      }
    },
    async close() {
      await saving;
      await relaying;
      relayClient.close();
      boardChanges.close();
      relayBoardChanges.close();
      sessionsChanges.close();
      inboxChanges.close();
      stopInboxChanges?.();
      boardWake.close();
      bridge?.boardSync?.close();
      stopNotificationEvents();
      try {
        await notifications.close();
        await httpPages?.close();
        await server.close();
      }
      finally {
        await navigation.close();
        await devices.close();
      }
    },
  };
}
