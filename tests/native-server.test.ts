import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { createNativeServer, probeNativeAddress } from '../host/native-server.mjs';
import { createPairingStore } from '../host/pairing-devices.mjs';
import { createNativeBridge } from '../host/native-bridge.mjs';
import { createNativePages } from '../host/native-pages.mjs';
import { cleanClient, understands } from '../host/native-client.mjs';

const API = '/api/v1';

async function directory(prefix = 'dudu-native-http-') {
  return mkdtemp(join(tmpdir(), prefix));
}

async function setup(t, options = {}) {
  const folder = await directory();
  const pairingStore = await createPairingStore({ folder });
  const server = await createNativeServer({
    host: '127.0.0.1', port: 0, computer: { id: 'private-id', name: 'Private Host' },
    pairingStore, dispatch: async () => ({}), ...options,
  });
  t.after(async () => {
    await server.close();
    await pairingStore.close();
    await rm(folder, { recursive: true, force: true });
  });
  return { pairingStore, server };
}

function tokenFrom(code) {
  return new URL(code.url).searchParams.get('pair');
}

function headers(token, extra = {}) {
  return { authorization: `Bearer ${token}`, ...extra };
}

async function post(server, path, token, body) {
  return fetch(`${server.address}${path}`, {
    method: 'POST',
    headers: headers(token, { 'content-type': 'application/json' }),
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
}

async function connect(server, token) {
  const response = await post(server, `${API}/connect`, token);
  assert.equal(response.status, 200);
  return response.json();
}

async function rpc(server, token, method, params = {}) {
  const response = await post(server, `${API}/request`, token, {
    id: randomUUID(), method, params,
  });
  assert.equal(response.status, 200);
  return response.json();
}

test('Android clients identify their platform without changing existing iPhone connections', async (t) => {
  const { pairingStore, server } = await setup(t, {
    dispatch: async (_method, _params, connection) => ({ clientName: connection.clientName }),
  });
  const code = await pairingStore.issue({ address: `${server.address}` });
  const token = tokenFrom(code);
  const response = await fetch(`${server.address}${API}/connect`, {
    method: 'POST', headers: headers(token, { 'x-dudu-client': 'android' }),
  });
  assert.equal(response.status, 200);
  assert.equal(pairingStore.list()[0].name, 'Android');
  assert.equal((await rpc(server, token, 'catalog.get')).result.clientName, 'Android');
  await connect(server, token);
  assert.equal((await rpc(server, token, 'catalog.get')).result.clientName, 'iPhone');
});

test('video covers send only JPEG data and playback tickets read byte ranges from the current watch', async (t) => {
  const bytes = Buffer.from('0123456789');
  const ranges: Array<[number, number]> = [];
  const params = { id: 'clip', attachmentId: 'message:0', seq: 1 };
  const poster = { mediaType: 'image/jpeg', data: '/9j/' };
  let covers = 0;
  const { pairingStore, server } = await setup(t, {
    async prepareVideo(value, connection) {
      assert.deepEqual(value, params);
      assert.ok(understands(connection.client, 'conversation.video-stream'));
      return {
        source: {
          bytes: bytes.length, mediaType: 'video/mp4',
          async *read(start, end) {
            ranges.push([start, end]);
            yield bytes.subarray(start, end + 1);
          },
        },
        assertCurrent() {},
      };
    },
    async readVideoCover() { covers++; return poster; },
  });
  const root = `${server.address}${API}/file/video`;
  const token = tokenFrom(await pairingStore.issue({ address: `${server.address}` }));
  await post(server, `${API}/connect`, token, { capabilities: ['conversation.video-stream'] });
  const request = (action, authorized = true) => fetch(`${root}/${action}`, {
    method: 'POST',
    headers: {
      ...(authorized ? headers(token) : {}), 'content-type': 'application/json', 'x-dudu-request-id': randomUUID(),
    },
    body: JSON.stringify(params),
  });
  for (const action of ['cover', 'stream']) {
    assert.equal((await request(action, false)).status, 401);
  }
  assert.deepEqual((await (await request('cover')).json()).result, { poster });
  assert.equal(covers, 1);
  const { result: { ticket } } = await (await request('stream')).json();
  assert.match(ticket, /^[A-Za-z0-9_-]{43}$/u);
  const url = `${root}/stream/${ticket}`;
  const metadata = await fetch(url, { method: 'HEAD' });
  assert.equal(metadata.headers.get('accept-ranges'), 'bytes');
  assert.equal(metadata.headers.get('content-length'), '10');
  assert.deepEqual(ranges, []);
  const response = await fetch(url, { headers: { Range: 'bytes=-3' } });
  assert.equal(response.status, 206);
  assert.equal(response.headers.get('content-range'), 'bytes 7-9/10');
  assert.equal(await response.text(), '789');
  assert.deepEqual(ranges, [[7, 9]]);
  const unsatisfiable = await fetch(url, { headers: { Range: 'bytes=10-' } });
  assert.equal(unsatisfiable.status, 416);
  assert.equal(unsatisfiable.headers.get('content-range'), 'bytes */10');
  await rpc(server, token, 'session.watch');
  assert.equal((await fetch(url)).status, 404);
});

test('a phone may say what it is and what it understands; one that says nothing is the baseline, and nothing it says can fail the connection', async (t) => {
  const { pairingStore, server } = await setup(t, { dispatch: async (_method, _params, connection) => ({ client: connection.client }) });
  const token = tokenFrom(await pairingStore.issue({ address: `${server.address}` }));
  const client = async () => (await rpc(server, token, 'catalog.get')).result.client;
  await connect(server, token); // an app that predates the declaration: no body at all
  assert.deepEqual(await client(), { platform: 'ios', capabilities: [] });
  const declared = await post(server, `${API}/connect`, token, { app: { platform: 'ios', version: '0.1.1', build: 150 }, capabilities: ['settings-ui-2', 'Bad Name', 'settings-ui-2', 7] });
  assert.equal(declared.status, 200);
  assert.deepEqual(await client(), { platform: 'ios', version: '0.1.1', build: '150', capabilities: ['settings-ui-2'] });
  assert.deepEqual(pairingStore.list()[0].client, { platform: 'ios', version: '0.1.1', build: '150', capabilities: ['settings-ui-2'] }, 'the device keeps what it said last');
  const garbage = await post(server, `${API}/connect`, token, { app: 'x', capabilities: 'y' });
  assert.equal(garbage.status, 200);
  assert.deepEqual(await client(), { platform: 'ios', capabilities: [] });
});

test('only a phone that declared a capability is given what needs it', () => {
  assert.equal(understands(cleanClient({ capabilities: ['settings-ui-2'] }, 'ios'), 'settings-ui-2'), true);
  assert.equal(understands(cleanClient({}, 'ios'), 'settings-ui-2'), false, 'an app that said nothing is the baseline');
  assert.equal(understands(undefined, 'settings-ui-2'), false);
  assert.deepEqual(cleanClient({ app: { platform: 'beos', version: '<script>', build: 'x' }, capabilities: new Array(100).fill('a') }, 'android'), { platform: 'android', capabilities: ['a'] });
  assert.equal(cleanClient({ capabilities: Array.from({ length: 100 }, (_, index) => `c${index}`) }).capabilities.length, 100);
});

test('native API uses authenticated HTTP only and limits the public probe to a metadata-free proof', async (t) => {
  let dispatchCount = 0;
  const { pairingStore, server } = await setup(t, {
    dispatch: async () => { dispatchCount++; return { sessions: [] }; },
  });

  for (const path of ['/', '/api/remote.mux', '/.well-known/dudu']) {
    const response = await fetch(`${server.address}${path}`);
    assert.equal(response.status, 404, path);
    assert.equal(response.headers.get('set-cookie'), null);
  }
  for (const path of [`${API}/connect`, `${API}/request`, `${API}/events`, `${API}/disconnect`]) {
    const response = await post(server, path);
    assert.equal(response.status, 401, path);
  }

  const nonce = '0123456789abcdefghijk';
  const probe = await post(server, `${API}/probe`, undefined, { nonce });
  assert.equal(probe.status, 200);
  const proof = await probe.json();
  assert.deepEqual(Object.keys(proof).sort(), ['proof', 'protocol']);
  assert.equal(proof.protocol, 1);
  assert.equal(proof.proof, pairingStore.proof(nonce));
  assert.equal(await probeNativeAddress(`${server.address}`, nonce), proof.proof);
  assert.equal(await probeNativeAddress(server.address, nonce), proof.proof);

  const code = await pairingStore.issue({ address: `${server.address}`, name: 'Office Mac' });
  const token = tokenFrom(code);
  const anonymous = await post(server, `${API}/request`, 'x'.repeat(43), {
    id: randomUUID(), method: 'session.list', params: {},
  });
  assert.equal(anonymous.status, 401);
  assert.equal(dispatchCount, 0);

  const ready = await connect(server, token);
  assert.equal(ready.type, 'ready');
  assert.equal(ready.protocol, 1);
  assert.equal(ready.computer.id, 'private-id');
  assert.equal(ready.capabilities.includes('session.watch'), true);
  const response = await rpc(server, token, 'session.list');
  assert.equal(response.ok, true);
  assert.deepEqual(response.result, { sessions: [] });
  const forbidden = await rpc(server, token, 'arbitrary.rpc');
  assert.equal(forbidden.error.code, 'METHOD_NOT_ALLOWED');
  assert.equal(dispatchCount, 1);

  assert.equal((await fetch(`${server.address}${API}/request?token=${token}`)).status, 405);
  assert.equal(await pairingStore.revoke(code.id), true);
  assert.equal(pairingStore.list().length, 0);
  assert.equal((await post(server, `${API}/request`, token, {
    id: randomUUID(), method: 'session.list', params: {},
  })).status, 401);
});

test('native file transfers authenticate before streaming and bypass only the JSON body budget', async (t) => {
  const content = Buffer.alloc(20 * 1024 * 1024 + 7, 0x71);
  let uploads = 0;
  let uploadChunks = 0;
  let downloads = 0;
  let failRead = false;
  const { pairingStore, server } = await setup(t, {
    maxRequestBytes: 4096,
    async uploadFile(params, data, connection, signal) {
      uploads++;
      assert.deepEqual(params, { id: 'current', name: 'large.mov' });
      assert.equal(connection.authenticated, true);
      let bytes = 0;
      for await (const part of data) {
        signal.throwIfAborted();
        uploadChunks++;
        assert.ok(part.every((byte) => byte === 0x71));
        bytes += part.length;
      }
      assert.equal(bytes, content.length);
      return { receiptId: 'file-receipt', name: 'large.mov', bytes };
    },
    async openVideo(params, connection) {
      downloads++;
      assert.deepEqual(params, { id: 'current', attachmentId: 'message:0', seq: 4 });
      assert.equal(connection.authenticated, true);
      return { bytes: content.length, mediaType: 'video/quicktime', data: (async function* () {
        for (let offset = 0; offset < content.length; offset += 64 * 1024) yield content.subarray(offset, offset + 64 * 1024);
        if (failRead) throw new Error('Provider integrity check failed');
      })() };
    },
  });
  const uploadPath = `${API}/file/upload?id=current&name=large.mov`;
  for (const path of [uploadPath, `${API}/file/video`]) {
    const denied = await fetch(`${server.address}${path}`, { method: 'POST' });
    assert.equal(denied.status, 401);
  }
  assert.equal(uploads + downloads, 0);
  const code = await pairingStore.issue({ address: `${server.address}` });
  const token = tokenFrom(code);
  await connect(server, token);
  const id = randomUUID();
  const uploaded = await fetch(`${server.address}${uploadPath}`, {
    method: 'POST', headers: headers(token, { 'content-type': 'application/octet-stream', 'x-dudu-request-id': id }), body: content,
  });
  assert.deepEqual(await uploaded.json(), { id, ok: true, result: { receiptId: 'file-receipt', name: 'large.mov', bytes: content.length } });
  assert.ok(uploadChunks > 1);
  const downloaded = await fetch(`${server.address}${API}/file/video`, {
    method: 'POST',
    headers: headers(token, { 'content-type': 'application/json', 'x-dudu-request-id': randomUUID() }),
    body: JSON.stringify({ id: 'current', attachmentId: 'message:0', seq: 4 }),
  });
  assert.equal(downloaded.headers.get('content-type'), 'video/quicktime');
  assert.equal(downloaded.headers.get('x-dudu-file-bytes'), String(content.length));
  assert.equal(downloaded.headers.get('content-length'), null, 'HTTP completion waits for the provider final integrity check');
  assert.deepEqual(Buffer.from(await downloaded.arrayBuffer()), content);
  failRead = true;
  await assert.rejects(async () => {
    const failed = await fetch(`${server.address}${API}/file/video`, {
      method: 'POST', headers: headers(token, { 'content-type': 'application/json', 'x-dudu-request-id': randomUUID() }),
      body: JSON.stringify({ id: 'current', attachmentId: 'message:0', seq: 4 }),
    });
    await failed.arrayBuffer();
  });
  const jsonTooLarge = await post(server, `${API}/request`, token, {
    id: randomUUID(), method: 'session.send', params: { text: 'x'.repeat(5000) },
  });
  assert.equal(jsonTooLarge.status, 413);
  await pairingStore.revoke(code.id);
  assert.equal((await fetch(`${server.address}${uploadPath}`, { method: 'POST', headers: headers(token) })).status, 401);
  assert.equal(uploads, 1);
  assert.equal(downloads, 2);
});

test('authenticated long polling delivers watch events and disconnect cancels the watch', async (t) => {
  let releaseWatch;
  let watchCancelled;
  const cancelled = new Promise((resolve) => { watchCancelled = resolve; });
  const { pairingStore, server } = await setup(t, {
    dispatch: async (method, _params, connection, { watchGeneration } = {}) => {
      if (method === 'session.watch') {
        const cancel = async () => { releaseWatch?.(); watchCancelled(); };
        connection.setWatch(cancel, watchGeneration);
        setTimeout(() => connection.sendEvent('session.snapshot', { session: { id: 's1' } }), 10);
        return { session: { id: 's1' } };
      }
      if (method === 'session.unwatch') {
        await connection.stopWatch();
        return {};
      }
      return {};
    },
  });
  const code = await pairingStore.issue({ address: `${server.address}` });
  const token = tokenFrom(code);
  await connect(server, token);
  const watch = await rpc(server, token, 'session.watch', { id: 's1' });
  assert.equal(watch.ok, true);

  const eventsResponse = await post(server, `${API}/events`, token, { cursor: 0, waitMs: 1_000 });
  assert.equal(eventsResponse.status, 200);
  const events = await eventsResponse.json();
  assert.equal(events.events.length, 1);
  assert.equal(events.events[0].topic, 'session.snapshot');
  assert.equal(events.events[0].params.session.id, 's1');
  assert.equal(events.cursor, events.events[0].id);

  await rpc(server, token, 'session.unwatch');
  await cancelled;

  releaseWatch = () => {};
  const closed = await post(server, `${API}/disconnect`, token);
  assert.equal(closed.status, 200);
  assert.equal((await post(server, `${API}/events`, token, { cursor: 0, waitMs: 0 })).status, 409);
});

test('authenticated HTTP disconnect disposes embedded page streams', { timeout: 5000 }, async (t) => {
  const folder = await directory('dudu-page-disconnect-http-');
  const pairingStore = await createPairingStore({ folder });
  let releaseDisposed;
  const disposed = new Promise((resolve) => { releaseDisposed = resolve; });
  const pages = createNativePages({
    frontend: {
      async document() {
        return {
          html: '<!doctype html><html lang="zh-Hans"></html>',
          async resource() { return undefined; },
        };
      },
    },
    pageRpc: {
      async invoke() { return { ok: true, value: {} }; },
      async open(endpoint, args) {
        assert.equal(endpoint, 'session/follow');
        assert.deepEqual(args, {
          request: {
            address: { kind: 'session', sessionId: 'review-session' },
            assistantStream: true,
          },
        });
        return {
          [Symbol.asyncIterator]() {
            return { async next() { return { done: true }; }, async return() { return { done: true }; } };
          },
          async dispose() { releaseDisposed(); },
        };
      },
    },
  });
  const bridge = createNativeBridge({
    rpc: {
      async call() { throw new Error('unexpected RPC'); },
      async open() { throw new Error('unexpected native stream'); },
    },
    pages,
  });
  const server = await createNativeServer({
    host: '127.0.0.1', port: 0, computer: { id: 'host', name: 'Mac' },
    pairingStore, dispatch: bridge.dispatch, onDisconnect: bridge.closeConnection,
  });
  t.after(async () => {
    await server.close();
    await pairingStore.close();
    await rm(folder, { recursive: true, force: true });
  });
  const credential = await pairingStore.issue({ address: `${server.address}` });
  const token = tokenFrom(credential);
  await connect(server, token);
  const request = async (method, params) => {
    const response = await rpc(server, token, method, params);
    assert.equal(response.ok, true, response.error?.code);
    return response.result;
  };
  const page = await request('web.open', { page: 'trace', sessionId: 'review-session' });
  await request('web.stream.open', {
    id: page.id, endpoint: 'session/follow',
    args: {
      request: {
        address: { kind: 'session', sessionId: 'review-session' },
        assistantStream: true,
      },
    },
  });
  assert.equal((await post(server, `${API}/disconnect`, token)).status, 200);
  await disposed;
});

test('background wake connections isolate from foreground connections and closed connections report DISCONNECTED', async (t) => {
  let midRequestBlocked;
  let releaseMidRequest;
  const blocked = new Promise((resolve) => { midRequestBlocked = resolve; });
  const gate = new Promise((resolve) => { releaseMidRequest = resolve; });
  const { pairingStore, server } = await setup(t, {
    dispatch: async (method) => {
      if (method === 'session.watch') {
        midRequestBlocked();
        await gate;
        throw new Error('connection closed while waiting');
      }
      return { ok: true, method };
    },
  });
  const code = await pairingStore.issue({ address: `${server.address}` });
  const token = tokenFrom(code);
  const deviceId = code.id;

  // 1. A background connect starts first (e.g. silent push / NotificationService) and does not mark the phone live.
  const bg = await (await post(server, `${API}/connect`, token, { background: true })).json();
  assert.equal(typeof bg.connectionId, 'string');
  assert.equal(server.isLive(deviceId), false);

  // 2. Foreground opens while background is still running: neither kills the other.
  const fg = await (await post(server, `${API}/connect`, token, { capabilities: ['board.push', 'connection.id'] })).json();
  assert.equal(typeof fg.connectionId, 'string');
  assert.notEqual(fg.connectionId, bg.connectionId);
  assert.equal(server.isLive(deviceId), true);

  // 3. Background completes its board read and disconnects by its own connectionId: foreground stays alive.
  const bgRead = await fetch(`${server.address}${API}/request`, {
    method: 'POST',
    headers: headers(token, { 'content-type': 'application/json', 'x-dudu-connection-id': bg.connectionId }),
    body: JSON.stringify({ id: randomUUID(), method: 'board.list', params: {} }),
  });
  assert.equal(bgRead.status, 200);
  assert.equal((await bgRead.json()).ok, true);

  const bgClose = await fetch(`${server.address}${API}/disconnect`, {
    method: 'POST',
    headers: headers(token, { 'content-type': 'application/json', 'x-dudu-connection-id': bg.connectionId }),
    body: '{}',
  });
  assert.equal(bgClose.status, 200);
  assert.equal(server.isLive(deviceId), true);

  const fgRead = await fetch(`${server.address}${API}/request`, {
    method: 'POST',
    headers: headers(token, { 'content-type': 'application/json', 'x-dudu-connection-id': fg.connectionId }),
    body: JSON.stringify({ id: randomUUID(), method: 'catalog.get', params: {} }),
  });
  assert.equal(fgRead.status, 200);
  assert.equal((await fgRead.json()).ok, true);

  // 4. Reusing the closed background connectionId returns 409 DISCONNECTED (not UPSTREAM_UNAVAILABLE).
  const stale = await fetch(`${server.address}${API}/events`, {
    method: 'POST',
    headers: headers(token, { 'content-type': 'application/json', 'x-dudu-connection-id': bg.connectionId }),
    body: JSON.stringify({ cursor: 0, waitMs: 0 }),
  });
  assert.equal(stale.status, 409);
  assert.equal((await stale.json()).error.code, 'DISCONNECTED');

  // 5. A stale disconnect from an older foreground connection does not close the newer one.
  const fg2 = await (await post(server, `${API}/connect`, token, { capabilities: ['board.push', 'connection.id'] })).json();
  await fetch(`${server.address}${API}/disconnect`, {
    method: 'POST',
    headers: headers(token, { 'content-type': 'application/json', 'x-dudu-connection-id': fg.connectionId }),
    body: '{}',
  });
  const fg2Read = await fetch(`${server.address}${API}/request`, {
    method: 'POST',
    headers: headers(token, { 'content-type': 'application/json', 'x-dudu-connection-id': fg2.connectionId }),
    body: JSON.stringify({ id: randomUUID(), method: 'catalog.get', params: {} }),
  });
  assert.equal(fg2Read.status, 200);
  assert.equal((await fg2Read.json()).ok, true);

  // 6. A request whose connection closes mid-dispatch also returns 409 DISCONNECTED.
  const inFlight = fetch(`${server.address}${API}/request`, {
    method: 'POST',
    headers: headers(token, { 'content-type': 'application/json', 'x-dudu-connection-id': fg2.connectionId }),
    body: JSON.stringify({ id: randomUUID(), method: 'session.watch', params: {} }),
  });
  await blocked;
  await fetch(`${server.address}${API}/disconnect`, {
    method: 'POST',
    headers: headers(token, { 'content-type': 'application/json', 'x-dudu-connection-id': fg2.connectionId }),
    body: '{}',
  });
  releaseMidRequest();
  const dropped = await inFlight;
  assert.equal(dropped.status, 409);
  assert.equal((await dropped.json()).error.code, 'DISCONNECTED');
});
