import assert from 'node:assert/strict';
import { createHash, createHmac, randomUUID } from 'node:crypto';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import http from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { gunzipSync } from 'node:zlib';
import { createAnswerLog } from '../host/answer-log.mjs';
import { createDuduControl } from '../host/dudu-control.mjs';
import { createNativeBridge } from '../host/native-bridge.mjs';
import { createNativeServer } from '../host/native-server.mjs';
import { createPairingStore } from '../host/pairing-devices.mjs';

// Text mode (docs/relay.md, 「文字模式」): what Relay's connection is handed on to is a listener that only this computer hears, and it serves the phone's native API without pictures, videos,
// files or DSH's web pages. The answers are the ones the phone already knows (`FORBIDDEN`), and a phone that did not declare `relay` is told nothing new.

const API = '/api/v1';
const HOST_ID = 'abcdefghijklmnop';

async function setup(t: any, options = {}) {
  const folder = await mkdtemp(join(tmpdir(), 'dudu-relay-mode-'));
  const pairingStore = await createPairingStore({ folder });
  const calls: any[] = [];
  const server = await createNativeServer({
    host: '127.0.0.1', port: 0, computer: { id: 'id', name: 'Host' }, pairingStore,
    dispatch: async (method: string, _params: any, _connection: any, context: any) => { calls.push({ method, viaRelay: context?.viaRelay === true }); return { done: true }; },
    uploadFile: async () => ({}), openVideo: async () => { throw new Error('not reached'); },
    httpHandler: async (_request: any, response: any) => { response.writeHead(200); response.end('page'); return true; },
    relayInfo: () => ({ hostId: HOST_ID }),
    ...options,
  });
  const relayPort = await server.startRelayListener();
  t.after(async () => { await server.close(); await pairingStore.close(); await rm(folder, { recursive: true, force: true }); });
  const token = new URL((await pairingStore.issue({ address: server.address })).url).searchParams.get('pair');
  return { server, calls, token, via: `http://127.0.0.1:${relayPort}`, direct: server.address };
}

const post = (base: string, path: string, token: string, body?: unknown, mode: boolean | 'full' = false) => fetch(`${base}${path}`, {
  method: 'POST', headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json', ...(mode ? { 'x-dudu-relay-mode': mode === true ? 'images' : mode } : {}) },
  ...(body === undefined ? {} : { body: JSON.stringify(body) }),
});
const rpc = async (base: string, token: string, method: string, params = {}, mode: boolean | 'full' = false) =>
  (await post(base, `${API}/request`, token, { id: randomUUID(), method, params }, mode)).json();

test('through Relay the phone is told it is in text mode, only if it said it understands Relay', async (t) => {
  const { token, via, direct } = await setup(t);
  assert.deepEqual(await (await post(via, `${API}/connect`, token, { app: { platform: 'ios', version: '0.5.0', build: '1' }, capabilities: ['relay'] })).json(), {
    type: 'ready', protocol: 1, computer: { id: 'id', name: 'Host' }, deviceId: (await (await post(via, `${API}/connect`, token, { capabilities: ['relay'] })).json()).deviceId,
    capabilities: ['session.watch', 'attachment.image'], textOnly: true, relay: { hostId: HOST_ID }, relayEnabled: true,
  });
  // An app that declared nothing (App Store build 143) is answered exactly as before, through either listener.
  const old = await (await post(via, `${API}/connect`, token)).json();
  assert.equal(old.textOnly, undefined);
  assert.equal(old.relay, undefined);
  assert.equal(old.relayEnabled, undefined);
  // The same app on the ordinary address: Relay's hostId is told, text mode is not.
  const home = await (await post(direct, `${API}/connect`, token, { capabilities: ['relay'] })).json();
  assert.deepEqual([home.textOnly, home.relay, home.relayEnabled], [undefined, { hostId: HOST_ID }, true]);
});

test('text mode serves the native API and refuses pictures, videos, files and DSH pages', async (t) => {
  const { token, via, direct, calls } = await setup(t);
  await post(via, `${API}/connect`, token, { capabilities: ['relay'] });

  assert.equal((await rpc(via, token, 'catalog.get')).ok, true);
  assert.deepEqual(calls.at(-1), { method: 'catalog.get', viaRelay: true });
  for (const method of ['session.attachment', 'session.file', 'assistant.reply.image', 'file.upload', 'web.open', 'web.resource', 'web.invoke', 'web.close', 'web.stream.open', 'web.stream.next', 'web.stream.close']) {
    const answer = await rpc(via, token, method);
    assert.equal(answer.ok, false, method);
    assert.equal(answer.error.code, 'FORBIDDEN', method);
  }
  assert.equal(calls.some((call) => call.method === 'session.attachment'), false, 'a refused method never reaches the business code');

  for (const path of [`${API}/file/upload`, `${API}/file/video`, `${API}/file/video/cover`]) {
    assert.equal((await post(via, path, token, {})).status, 403, path);
  }
  assert.equal((await fetch(`${via}${API}/file/video/stream/${'a'.repeat(43)}`)).status, 403);
  assert.equal((await fetch(`${via}/web/open`, { method: 'POST' })).status, 404, 'DSH pages are not served through Relay');
  assert.equal((await fetch(`${via}/ui/page`)).status, 404);
  assert.equal((await fetch(`${direct}/web/open`, { method: 'POST' })).status, 200, 'the ordinary address still serves them');

  // A request over Relay is text mode even on a connection that was made on the ordinary address.
  await post(direct, `${API}/connect`, token, { capabilities: ['relay'] });
  assert.equal((await rpc(via, token, 'session.attachment')).error.code, 'FORBIDDEN');
  assert.equal((await rpc(direct, token, 'session.attachment')).ok, true, 'and a request on the ordinary address is not');
});

test('a legacy image-mode Relay tunnel enables only native photos, and extensions are opt-in', async (t) => {
  const { token, via, direct } = await setup(t);
  const capabilities = ['relay', 'relay.images'];
  assert.equal((await (await post(via, `${API}/connect`, token, { capabilities: ['relay'] }, true)).json()).relayImages, undefined);
  assert.equal((await (await post(direct, `${API}/connect`, token, { capabilities }, true)).json()).relayImages, undefined);
  const ready = await (await post(via, `${API}/connect`, token, { capabilities }, true)).json();
  assert.equal(ready.textOnly, true);
  assert.equal(ready.relayImages, true);

  const photo = { dataBase64: 'a'.repeat(1024 * 1024), mimeType: 'image/png' };
  for (const [method, params] of [
    ['session.attachment', {}], ['assistant.reply.image', {}],
    ['session.send', { attachments: [photo] }], ['assistant.forward', { attachments: [photo] }], ['issue.create', { attachments: [photo] }],
  ] as const) {
    assert.equal((await rpc(via, token, method, params, true)).ok, true, method);
  }
  // A new tunnel can be in text mode while the phone still holds the old `ready`.
  assert.equal((await rpc(via, token, 'session.attachment')).error.code, 'FORBIDDEN');
  for (const [method, params] of [
    ['session.attachment', { kind: 'video' }], ['session.file', {}], ['web.open', {}],
    ['file.upload', {}], ['session.send', { attachments: [{ receiptId: 'file' }] }],
    ['assistant.forward', { files: [{ data: 'file' }] }],
  ] as const) {
    assert.equal((await rpc(via, token, method, params, true)).error.code, 'FORBIDDEN', method);
  }
  assert.equal((await post(via, `${API}/file/upload`, token, {}, true)).status, 403);
  for (const method of ['session.send', 'assistant.forward', 'issue.create']) {
    assert.equal((await rpc(via, token, method, { attachments: [{ ...photo, dataBase64: 'YQ==' }] })).error.code, 'FORBIDDEN', method);
  }
});

test('a full-mode tunnel grants both phones their ordinary attachment and page access', async (t) => {
  const bytes = Buffer.from([0, 127, 255, 64]);
  const { token, via, calls } = await setup(t, {
    async uploadFile(_params, chunks) {
      const received = [];
      for await (const chunk of chunks) received.push(chunk);
      assert.deepEqual(Buffer.concat(received), bytes);
      return { bytes: bytes.length };
    },
    async prepareVideo() {
      return {
        source: {
          bytes: bytes.length, mediaType: 'video/mp4',
          async *read(start, end) { yield bytes.subarray(start, end + 1); },
        },
        assertCurrent() {},
      };
    },
  });
  for (const platform of ['ios', 'android']) {
    const ready = await (await post(via, API + '/connect', token, { app: { platform }, capabilities: ['relay'] }, 'full')).json();
    assert.equal(ready.relay.hostId, HOST_ID);
    assert.equal(ready.textOnly, undefined);
    for (const method of ['session.attachment', 'assistant.reply.image', 'session.file', 'file.upload', 'session.send', 'web.open']) {
      assert.equal((await rpc(via, token, method, { attachments: [{ receiptId: 'file' }] }, 'full')).ok, true, method);
      assert.deepEqual(calls.at(-1), { method, viaRelay: false });
    }
    const fileHeaders = { authorization: `Bearer ${token}`, 'x-dudu-request-id': randomUUID(), 'x-dudu-relay-mode': 'full' };
    const upload = await fetch(via + API + '/file/upload?id=s&name=test.bin', {
      method: 'POST', headers: { ...fileHeaders, 'content-type': 'application/octet-stream' }, body: bytes,
    });
    assert.equal((await upload.json()).result.bytes, bytes.length);
    const stream = await fetch(via + API + '/file/video/stream', {
      method: 'POST', headers: { ...fileHeaders, 'content-type': 'application/json' }, body: '{}',
    });
    const { result: { ticket } } = await stream.json();
    const video = await fetch(via + API + '/file/video/stream/' + ticket, {
      headers: { range: 'bytes=1-2', 'x-dudu-relay-mode': 'full' },
    });
    assert.equal(video.status, 206);
    assert.deepEqual(Buffer.from(await video.arrayBuffer()), bytes.subarray(1, 3));
    assert.equal((await post(via, '/web/open', token, {}, 'full')).status, 200);
    assert.equal((await post(via, '/outside', token, {}, 'full')).status, 404);
    assert.equal((await post(via, API + '/file/upload', 'invalid', {}, 'full')).status, 401);
    assert.equal((await rpc(via, token, 'session.file')).error.code, 'FORBIDDEN');
    assert.equal((await post(via, API + '/events', token, { cursor: 0, waitMs: 0 })).status, 409);
  }
});

test('a request through Relay may not weigh more than a megabyte, and switching Relay off closes the phones that came through it', async (t) => {
  const { server, token, via, direct } = await setup(t);
  await post(via, `${API}/connect`, token, { capabilities: ['relay'] });
  const big = await post(via, `${API}/request`, token, { id: randomUUID(), method: 'catalog.get', params: { pad: 'x'.repeat(1024 * 1024) } });
  assert.equal(big.status, 413);
  await server.stopRelayListener();
  assert.equal(server.relayPort(), undefined);
  assert.equal((await post(direct, `${API}/request`, token, { id: randomUUID(), method: 'catalog.get', params: {} })).status, 409, 'the phone that came through Relay is closed');
});

test('a restricted Relay keeps web destinations in the navigation catalog', async () => {
  const snapshot = {
    schemaVersion: 1, available: true, updatedAt: 1,
    sidebar: [{ id: 'board', open: { native: 'board' } }, { id: 'plugins', open: { web: { page: 'plugins' } } }, { id: 'dudu.tasks', open: { native: 'schedule', target: 'dudu-tasks' } }],
    views: [{ id: 'trajectory', open: { web: { page: 'trace', target: 'trajectory' } } }],
    settings: [
      { id: 'dudu.general', open: { native: 'dudu-settings', target: 'general', web: { page: 'dudu', target: 'general' } } },
      { id: 'dsh', open: { native: 'dsh-settings' } },
      { id: 'general', open: { web: { page: 'settings', target: 'general' } } },
    ],
  };
  const bridge = createNativeBridge({ rpc: { async call() {}, async open() {} }, navigation: { get: () => snapshot } });
  assert.deepEqual(await bridge.dispatch('navigation.get', {}, {}, { viaRelay: true }), snapshot);
});

test('a pairing link carries Relay\'s hostId only when it is well formed', async (t) => {
  const folder = await mkdtemp(join(tmpdir(), 'dudu-relay-link-'));
  const pairingStore = await createPairingStore({ folder });
  t.after(async () => { await pairingStore.close(); await rm(folder, { recursive: true, force: true }); });
  const link = async (relay?: string) => new URL((await pairingStore.issue({ address: 'http://192.168.1.2:3170', relay })).url).searchParams;
  assert.equal((await link(HOST_ID)).get('relay'), HOST_ID);
  for (const bad of ['ABCDEFGHIJKLMNOP', 'abcdefghijklmno', 'abcdefghijklmno1', '../../x', undefined]) assert.equal((await link(bad as any)).has('relay'), false, String(bad));
});

test('the switch of 手机控制 turns Relay on and off, remembers it, puts only the hostId in the pairing link, and shows no address', async (t) => {
  const folder = await mkdtemp(join(tmpdir(), 'dudu-relay-control-'));
  const clients: any[] = [];
  const fake = () => {
    const client: any = { calls: [] as string[], current: 'off', ready: async () => HOST_ID, hostId: () => HOST_ID, status: () => client.current,
      start: () => { client.calls.push('start'); client.current = 'connecting'; }, stop: () => { client.calls.push('stop'); client.current = 'off'; }, close: () => { client.calls.push('close'); } };
    clients.push(client);
    return client;
  };
  const open = () => createDuduControl({ folder, host: '127.0.0.1', port: 0, dispatch: async () => ({}), resolveLanAddress: () => '127.0.0.1', createRelay: fake });
  const call = async (control: any, action: string, body: unknown = {}) => {
    const response = await control.handle(action, new Request(`http://localhost/api/dudu/${action}`, { method: 'POST', body: JSON.stringify(body) }));
    return { status: response.status, value: await response.json() };
  };
  let control = await open();
  t.after(async () => { try { await control.close(); } finally { await rm(folder, { recursive: true, force: true }); } });

  assert.deepEqual((await call(control, 'state')).value.relay, { enabled: false, status: 'off' });
  assert.equal(control.server.relayPort(), undefined, 'no listener for Relay while it is off');
  assert.equal((await call(control, 'relay', { enabled: 'yes' })).status, 400, 'only a boolean switches it');

  const on = (await call(control, 'relay', { enabled: true })).value;
  assert.deepEqual(on.relay, { enabled: true, status: 'connecting', hostId: HOST_ID });
  assert.ok(control.server.relayPort() > 0, 'the listener that only this computer hears is open');
  assert.deepEqual(JSON.parse(await readFile(join(folder, 'relay.json'), 'utf8')), { enabled: true });
  assert.deepEqual((await call(control, 'state')).value.relay, on.relay);

  const code = (await call(control, 'generate', { name: 'Mac', addresses: [] })).value;
  const pairing = new URL(code.url).searchParams;
  assert.equal(pairing.get('relay'), HOST_ID, 'the link carries the hostId');
  assert.deepEqual(code.addresses.at(-1), { kind: 'relay' }, 'the dialog is told that Relay is in the code, with no address');
  assert.equal(JSON.stringify(code.addresses).includes('dudu-relay'), false);

  // A never-used test code can prove the computer and redeem through the Relay listener alone.
  const via = `http://127.0.0.1:${control.server.relayPort()}`;
  const nonce = randomUUID();
  const token = pairing.get('pair')!;
  const proof = await (await fetch(`${via}${API}/probe`, {
    method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ nonce, deviceId: code.id }),
  })).json();
  assert.deepEqual(proof, {
    protocol: 1, computerId: pairing.get('computer'), deviceId: code.id,
    deviceProof: createHmac('sha256', createHash('sha256').update(token).digest())
      .update(`dudu-route:v1:${nonce}:${pairing.get('computer')}:${code.id}`).digest('base64url'),
  });
  assert.equal((await (await post(via, `${API}/connect`, token, { capabilities: ['relay'] })).json()).deviceId, code.id);

  // The next start connects again by itself.
  await control.close();
  control = await open();
  // Switching it on again waits for the start that is already under way (the switch is one operation at a time) and changes nothing.
  assert.deepEqual((await call(control, 'relay', { enabled: true })).value.relay, on.relay);
  assert.equal(clients.length, 2);
  assert.deepEqual(clients[1].calls, ['start']);

  const off = (await call(control, 'relay', { enabled: false })).value;
  assert.deepEqual(off.relay, { enabled: false, status: 'off' });
  assert.equal(control.server.relayPort(), undefined);
  assert.deepEqual(JSON.parse(await readFile(join(folder, 'relay.json'), 'utf8')), { enabled: false });
  assert.equal(new URL((await call(control, 'generate', { name: 'Mac', addresses: [] })).value.url).searchParams.has('relay'), false, 'no Relay in the link while it is off');

  // Connected Relay-capable phones receive live route updates on save and Relay toggle, and see relayEnabled: false when Relay is off.
  const pairToken = new URL((await control.devices.issue({ address: control.server.address })).url).searchParams.get('pair')!;
  const initialReady = await (await post(control.server.address, `${API}/connect`, pairToken, { capabilities: ['relay'] })).json();
  assert.equal(initialReady.relay, undefined);
  assert.equal(initialReady.relayEnabled, false);
  await call(control, 'save', { name: 'Mac', addresses: ['https://remote.example:8443'] });
  await call(control, 'save', { name: 'Mac', addresses: [] });
  await call(control, 'relay', { enabled: true });
  await call(control, 'relay', { enabled: false });
  const polled = await (await post(control.server.address, `${API}/events`, pairToken, { cursor: 0, waitMs: 0 })).json();
  const routeEvents = polled.events.filter((item: any) => item.topic === 'routes.changed').map((item: any) => item.params);
  assert.equal(routeEvents.length, 4);
  assert.equal(routeEvents[0].addresses.some((route: any) => route.url === 'https://remote.example:8443'), true);
  assert.deepEqual(routeEvents[1].addresses.map((route: any) => route.kind), ['lan']);
  assert.deepEqual([routeEvents[2].relay, routeEvents[2].relayEnabled], [{ hostId: HOST_ID }, true]);
  assert.deepEqual([routeEvents[3].relay, routeEvents[3].relayEnabled], [undefined, false]);
});

test('an answer through Relay is gzipped when the phone takes gzip and it is big enough; the ordinary address and a phone that does not ask are answered as before', async (t) => {
  const board = { rows: Array.from({ length: 300 }, (_, index) => ({ id: `s${index}`, title: `会话 ${index}`, preview: '已装到 chuchu 的 iPhone，真机读回是 0.5.0。'.repeat(2), unread: index % 3 === 0 })) };
  const { token, via, direct } = await setup(t, { dispatch: async (method: string) => (method === 'workspace.list' ? { done: true } : board) });
  await post(via, `${API}/connect`, token, { capabilities: ['relay'] });
  // The raw answer: fetch would unpack it by itself.
  const ask = (base: string, method: string, encoding?: string) => new Promise<{ headers: http.IncomingHttpHeaders; body: Buffer }>((resolve, reject) => {
    const request = http.request(`${base}${API}/request`, { method: 'POST', headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json', ...(encoding ? { 'accept-encoding': encoding } : {}) } }, (response) => {
      const chunks: Buffer[] = [];
      response.on('data', (chunk) => chunks.push(chunk));
      response.on('end', () => resolve({ headers: response.headers, body: Buffer.concat(chunks) }));
    });
    request.on('error', reject);
    request.end(JSON.stringify({ id: randomUUID(), method, params: {} }));
  });

  const packed = await ask(via, 'catalog.get', 'gzip, deflate, br');
  assert.equal(packed.headers['content-encoding'], 'gzip');
  assert.equal(packed.headers.vary, 'Accept-Encoding');
  assert.equal(Number(packed.headers['content-length']), packed.body.length);
  const plain = JSON.parse(gunzipSync(packed.body).toString('utf8'));
  assert.deepEqual([plain.ok, plain.result.rows.length], [true, 300]);
  assert.ok(packed.body.length < gunzipSync(packed.body).length / 4, 'the text is a fraction of what it was');

  for (const [base, method, encoding, why] of [
    [via, 'catalog.get', undefined, 'a phone that does not ask'],
    [via, 'catalog.get', 'gzip;q=0', 'a phone that refuses gzip'],
    [via, 'workspace.list', 'gzip', 'an answer too small to be worth it'],
    [direct, 'catalog.get', 'gzip', 'the ordinary address'],
  ] as const) {
    const answer = await ask(base, method, encoding);
    assert.equal(answer.headers['content-encoding'], undefined, why);
    assert.equal(JSON.parse(answer.body.toString('utf8')).ok, true, why);
  }
});

test('the answer names the call it is for, so that a Relay can say in its log what the bytes were for; a method the API does not have is not named', async (t) => {
  const { token, via } = await setup(t);
  await post(via, `${API}/connect`, token, { capabilities: ['relay'] });
  const named = await post(via, `${API}/request`, token, { id: randomUUID(), method: 'catalog.get', params: {} });
  assert.equal(named.headers.get('x-dudu-rpc'), 'catalog.get');
  const unknown = await post(via, `${API}/request`, token, { id: randomUUID(), method: 'x'.repeat(40), params: {} });
  assert.equal(unknown.headers.get('x-dudu-rpc'), null);
});

test('a big answer is told in the answers log with its call, its bytes before and after gzip and whether the phone came through Relay; a small one is not told', async (t) => {
  const lines: any[] = [];
  const big = { rows: Array.from({ length: 300 }, (_, index) => ({ id: `s${index}`, title: `会话 ${index}`, preview: '已装到 chuchu 的 iPhone，真机读回是 0.5.0。'.repeat(4) })) };
  const { token, via, direct } = await setup(t, { answerLog: { record: (line: any) => lines.push(line) }, dispatch: async (method: string) => (method === 'workspace.list' ? { done: true } : big) });
  await post(via, `${API}/connect`, token, { capabilities: ['relay'] });
  assert.equal((await rpc(via, token, 'catalog.get')).ok, true);   // fetch asks for gzip by itself
  assert.equal((await rpc(direct, token, 'catalog.get')).ok, true);
  assert.equal((await rpc(via, token, 'workspace.list')).ok, true);
  assert.deepEqual(lines.map((line) => [line.method, line.relay]), [['catalog.get', true], ['catalog.get', false]]);
  const [relayed, local] = lines;
  assert.ok(relayed.raw >= 20 * 1024 && relayed.sent < relayed.raw / 4, 'through Relay: the bytes sent are the gzipped ones');
  assert.equal(local.sent, local.raw, 'on the ordinary address nothing is gzipped');
});

test('local traffic totals include small UTF-8 RPC replies and idle and compressed event polls without recording their contents', async (t) => {
  const folder = await mkdtemp(join(tmpdir(), 'dudu-traffic-log-'));
  const answerLog = createAnswerLog(folder);
  t.after(async () => { await answerLog.flush(); await rm(folder, { recursive: true, force: true }); });
  const secret = '测试会话正文';
  const { token, server, direct, via } = await setup(t, {
    answerLog,
    dispatch: async (_method, params) => params.known
      ? { unchanged: true }
      : { conversations: [{ title: secret }] },
    readBoardUpdate: async (_connection, cursor) => ({
      syncBase: cursor, syncCursor: 'private-next-cursor', patches: [{ upserts: [{ title: secret.repeat(500) }] }],
    }),
  });
  await (await post(direct, `${API}/connect`, token)).json();
  await (await post(via, `${API}/connect`, token, { capabilities: ['board.sync'] })).json();

  async function measure(base: string, path: string, payload: object, gzip = false) {
    const response = await post(base, `${API}/${path}`, token, payload);
    assert.equal(response.status, 200);
    assert.equal(response.headers.get('content-encoding'), gzip ? 'gzip' : null);
    const responseBytes = Number(response.headers.get('content-length'));
    const decodedBytes = (await response.arrayBuffer()).byteLength;
    if (gzip) assert.ok(responseBytes > 0 && responseBytes < decodedBytes);
    else assert.equal(responseBytes, decodedBytes);
    return { requestBytes: Buffer.byteLength(JSON.stringify(payload)), responseBytes };
  }

  const rpcBody = { id: randomUUID(), method: 'board.list', params: { tab: 'all', input: secret } };
  const first = await measure(direct, 'request', rpcBody);
  const second = await measure(direct, 'request', { ...rpcBody, id: randomUUID() });
  const unchanged = await measure(direct, 'request', { ...rpcBody, id: randomUUID(), params: { known: 'private-version' } });
  const idle = await measure(direct, 'events', { cursor: 0, waitMs: 0 });
  const patch = await measure(via, 'events', { cursor: 0, waitMs: 0, boardCursor: 'private-cursor' }, true);
  const rejected = await post(direct, `${API}/request`, 'invalid', rpcBody);
  assert.equal(rejected.status, 401);
  await rejected.arrayBuffer();
  await server.close();

  const log = await readFile(join(folder, 'diagnostics', 'traffic.jsonl'), 'utf8');
  assert.deepEqual(JSON.parse(log).calls, [
    { route: 'direct', method: 'board.list', kind: 'list', count: 2,
      requestBytes: first.requestBytes + second.requestBytes, responseBytes: first.responseBytes + second.responseBytes,
      maxResponseBytes: Math.max(first.responseBytes, second.responseBytes) },
    { route: 'direct', method: 'board.list', kind: 'unchanged', count: 1, ...unchanged, maxResponseBytes: unchanged.responseBytes },
    { route: 'direct', method: 'events', kind: 'idle', count: 1, ...idle, maxResponseBytes: idle.responseBytes },
    { route: 'relay', method: 'events', kind: 'board-delta', count: 1, ...patch, maxResponseBytes: patch.responseBytes },
  ]);
  assert.ok([secret, token, rpcBody.id, 'private-version', 'private-cursor', 'private-next-cursor'].every((value) => !log.includes(value)));
});
