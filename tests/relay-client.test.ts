import assert from 'node:assert/strict';
import { createPublicKey, randomBytes, verify } from 'node:crypto';
import { mkdtemp, rm, stat } from 'node:fs/promises';
import http from 'node:http';
import http2 from 'node:http2';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { relayDelay } from '../host/relay-backoff.mjs';
import { createRelayClient, hostIdOf, loadRelayIdentity, networkSignature } from '../host/relay-client.mjs';

// The contract between this computer and Relay (docs/relay.md, 「协议」): the signed Upgrade request, HTTP/2 in which Relay is the client, and what is handed on to the plugin's own listener.
// A fake Relay in Node stands in for the Go server; a fake listener stands in for the plugin's native server.

async function fakeRelay(t: any) {
  const state: any = { tunnels: [], requests: [], mode: 'text' };
  const server = http.createServer((_request, response) => { response.writeHead(404); response.end(); });
  server.on('upgrade', (request, socket) => {
    const fields = Object.fromEntries(String(request.headers.authorization).replace(/^Dudu-Relay /u, '').split(',').map((part) => part.split(/=(.*)/su).slice(0, 2)));
    const pub = Buffer.from(fields.pub, 'base64url');
    const key = createPublicKey({ key: Buffer.concat([Buffer.from('302a300506032b6570032100', 'hex'), pub]), format: 'der', type: 'spki' });
    const valid = request.method === 'POST' && request.url === '/v1/tunnel' && request.headers.upgrade === 'dudu-tunnel'
      && verify(null, Buffer.from(`dudu-relay-v1\nPOST\n/v1/tunnel\n${fields.ts}\n${fields.id}`), key, Buffer.from(fields.sig, 'base64url'));
    if (!valid) { socket.end('HTTP/1.1 401 Unauthorized\r\ncontent-length: 0\r\nconnection: close\r\n\r\n'); state.refused = (state.refused ?? 0) + 1; return; }
    const challenge = state.challengeFor?.(fields, request.headers);
    if (challenge) {
      socket.end(`HTTP/1.1 401 Unauthorized\r\nX-Dudu-Relay-Challenge: ${challenge}\r\nContent-Length: 0\r\nConnection: close\r\n\r\n`);
      return;
    }
    socket.write(`HTTP/1.1 101 Switching Protocols\r\nUpgrade: dudu-tunnel\r\nConnection: Upgrade\r\nX-Dudu-Relay-Host: ${hostIdOf(pub)}\r\nX-Dudu-Relay-Mode: ${state.mode}\r\n\r\n`);
    const session = http2.connect('http://relay.invalid', { createConnection: () => socket });
    session.on('error', () => {});
    socket.on('error', () => {});
    const tunnel = { socket, session, hostId: hostIdOf(pub) };
    state.tunnels.push(tunnel);
    state.onTunnel?.(tunnel);
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  state.url = `http://127.0.0.1:${(server.address() as any).port}`;
  t.after(async () => { for (const tunnel of state.tunnels) tunnel.socket.destroy(); server.closeAllConnections(); await new Promise((resolve) => server.close(resolve)); });
  return state;
}

async function listener(t: any, handler: (request: http.IncomingMessage, response: http.ServerResponse) => void) {
  const server = http.createServer(handler);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  t.after(async () => { server.closeAllConnections(); await new Promise((resolve) => server.close(resolve)); });
  return (server.address() as any).port as number;
}

function ask(tunnel: any, headers: Record<string, string>, body?: string) {
  return new Promise<{ status: number; headers: any; body: string }>((resolve, reject) => {
    const stream = tunnel.session.request({ ':method': 'POST', ...headers });
    let status = 0;
    let received: any = {};
    const chunks: Buffer[] = [];
    stream.on('response', (value: any) => { status = value[':status']; received = value; });
    stream.on('data', (chunk: Buffer) => chunks.push(chunk));
    stream.on('end', () => resolve({ status, headers: received, body: Buffer.concat(chunks).toString('utf8') }));
    stream.on('error', reject);
    stream.end(body);
  });
}

const connected = (client: any) => new Promise<void>((resolve) => {
  if (client.status() === 'connected') resolve();
  const timer = setInterval(() => { if (client.status() === 'connected') { clearInterval(timer); resolve(); } }, 5);
});

test('only first enrollment invokes the release helper and signs the server challenge', { timeout: 5000 }, async (t) => {
  const folder = await mkdtemp(join(tmpdir(), 'dudu-enroll-'));
  t.after(() => rm(folder, { recursive: true, force: true }));
  const relay = await fakeRelay(t);
  const challenge = randomBytes(40).toString('base64url');
  const release = { batch: 'test', proof: randomBytes(32).toString('base64url') };
  const requests: { id: string; pub: string; batch?: string; proof?: string }[] = [];
  relay.challengeFor = (fields: Record<string, string>, headers: Record<string, string>) => {
    requests.push({ id: fields.id, pub: fields.pub, batch: headers['x-dudu-relay-batch'], proof: headers['x-dudu-relay-proof'] });
    if (requests.length === 1) return challenge;
  };
  const helperCalls: string[][] = [];
  let established: () => void;
  const client = createRelayClient({
    folder, server: relay.url, watch: false, forwardPort: () => 1,
    proveEnrollment: async (origin: string, pub: Buffer, nonce: string) => {
      helperCalls.push([origin, pub.toString('base64url'), nonce]);
      return release;
    },
    onChange: (status: string) => { if (status === 'connected') established(); },
  });
  t.after(() => client.close());
  for (let i = 0; i < 2; i++) {
    const online = new Promise<void>((resolve) => { established = resolve; });
    client.start();
    await online;
    client.stop();
  }
  assert.equal(requests.length, 3);
  const [first, enrolled, reconnect] = requests;
  assert.deepEqual(helperCalls, [[relay.url, first.pub, challenge]]);
  assert.deepEqual(enrolled, { pub: first.pub, id: 'enroll.' + challenge, ...release });
  assert.equal(reconnect.pub, first.pub);
  for (const request of [first, reconnect]) {
    assert.match(request.id, /^[A-Za-z0-9_-]{22}$/u);
    assert.equal(request.proof, undefined);
    assert.equal(request.batch, undefined);
  }
  assert.notEqual(first.id, reconnect.id);
});

test('with the network watch on, which is how the plugin runs it, starting the client still reaches Relay', { timeout: 5000 }, async (t) => {
  // Every other test here turns the watch off. A local variable named like networkSignature() once hid that function: start() threw before it connected and the plugin never reached Relay (2026-12-10).
  const folder = await mkdtemp(join(tmpdir(), 'dudu-relay-watch-'));
  t.after(() => rm(folder, { recursive: true, force: true }));
  const relay = await fakeRelay(t);
  const client = createRelayClient({ folder, server: relay.url, forwardPort: () => 1 });
  t.after(() => client.close());
  client.start();
  await connected(client);
  assert.equal(relay.tunnels.length, 1);
});

test('the computer signs in, is answered over HTTP/2, and hands only the native API on to its own listener', async (t) => {
  const folder = await mkdtemp(join(tmpdir(), 'dudu-relay-client-'));
  t.after(() => rm(folder, { recursive: true, force: true }));
  const relay = await fakeRelay(t);
  const seen: any[] = [];
  const port = await listener(t, (request, response) => {
    const chunks: Buffer[] = [];
    request.on('data', (chunk) => chunks.push(chunk));
    request.on('end', () => {
      seen.push({ method: request.method, url: request.url, host: request.headers.host, authorization: request.headers.authorization, requestId: request.headers['x-dudu-request-id'], forwarded: request.headers['x-forwarded-for'], relayMarker: request.headers['x-dudu-relay-mode'], body: Buffer.concat(chunks).toString('utf8') });
      response.writeHead(200, { 'content-type': 'application/json', 'set-cookie': ['a=1', 'b=2'], connection: 'keep-alive' });
      response.end('{"ok":true}');
    });
  });
  const client = createRelayClient({ folder, server: relay.url, forwardPort: () => port, watch: false });
  t.after(() => client.close());
  assert.equal(client.status(), 'off');
  const hostId = await client.ready();
  assert.match(hostId, /^[a-z2-7]{16}$/u);
  assert.equal(client.hostId(), hostId, 'settings can show the ID before the tunnel connects');
  assert.equal(((await stat(join(folder, 'relay-host.json'))).mode & 0o777), 0o600, 'the key is kept private');
  assert.equal((await loadRelayIdentity(folder)).hostId, hostId, 'the same key is read again');

  client.start();
  assert.equal(client.status(), 'connecting');
  await connected(client);
  assert.equal(relay.tunnels[0].hostId, hostId, 'Relay derived the same hostId from the signed public key');

  const answer = await ask(relay.tunnels[0], { ':path': '/api/v1/connect?x=1', authorization: 'Bearer token', 'x-dudu-request-id': 'kept', 'x-dudu-relay-mode': 'images', 'x-forwarded-for': '1.2.3.4', host: 'evil.example', 'content-type': 'application/json' }, '{"a":1}');
  assert.equal(answer.status, 200);
  assert.equal(answer.body, '{"ok":true}');
  assert.deepEqual(answer.headers['set-cookie'], ['a=1', 'b=2']);
  assert.equal(answer.headers.connection, undefined, 'hop-by-hop headers do not cross to HTTP/2');
  assert.deepEqual(seen, [{ method: 'POST', url: '/api/v1/connect?x=1', host: `127.0.0.1:${port}`, authorization: 'Bearer token', requestId: 'kept', forwarded: undefined, relayMarker: undefined, body: '{"a":1}' }]);

  for (const path of ['/web/open', '/ui/x', '/api/v1/../web/open', '/', '/api/v1']) {
    const refused = await ask(relay.tunnels[0], { ':path': path });
    assert.equal(refused.status, 404, path);
  }
  assert.equal(seen.length, 1, 'nothing outside the native API reached the listener');

  client.stop();
  relay.mode = 'images';
  const upgraded = new Promise<void>((resolve) => { relay.onTunnel = resolve; });
  client.start();
  await upgraded;
  await ask(relay.tunnels[1], { ':path': '/api/v1/connect', 'x-dudu-relay-mode': 'text' });
  assert.equal(seen.at(-1).relayMarker, 'images', 'only the tunnel handshake can enable images');
  client.stop();
  relay.mode = 'full';
  const full = new Promise<void>((resolve) => { relay.onTunnel = resolve; });
  client.start();
  await full;
  for (const path of ['/api/v1/file/video', '/web/open', '/ui/session/assets/main.js']) {
    assert.equal((await ask(relay.tunnels[2], { ':path': path, 'x-dudu-relay-mode': 'text' })).status, 200);
    assert.equal(seen.at(-1).relayMarker, 'full');
    if (!path.startsWith('/api/')) assert.equal(seen.at(-1).host, hostId + '.' + new URL(relay.url).host);
  }
  assert.equal((await ask(relay.tunnels[2], { ':path': '/outside' })).status, 404);

});

test('a request that Relay cancels is cancelled on this computer too, and a dropped connection is tried again with the backoff', async (t) => {
  const folder = await mkdtemp(join(tmpdir(), 'dudu-relay-client-'));
  t.after(() => rm(folder, { recursive: true, force: true }));
  const relay = await fakeRelay(t);
  let hold: (() => void) | undefined;
  const cancelled = new Promise<void>((resolve) => { hold = resolve; });
  const port = await listener(t, (request, response) => {
    response.writeHead(200, { 'content-type': 'text/plain' });
    response.write('start');
    response.on('close', () => hold?.());
    request.resume();
  });
  const timers: { run: () => void; ms: number; cleared: boolean }[] = [];
  const client = createRelayClient({
    folder, server: relay.url, forwardPort: () => port, watch: false, random: () => 0.5,
    setTimer: (run: () => void, ms: number) => { const timer = { run, ms, cleared: false, unref() {} }; timers.push(timer); return timer; },
    clearTimer: (timer: any) => { if (timer) timer.cleared = true; },
  });
  t.after(() => client.close());
  client.start();
  await connected(client);

  const stream = relay.tunnels[0].session.request({ ':method': 'GET', ':path': '/api/v1/events' });
  await new Promise<void>((resolve) => stream.on('data', () => resolve()));
  stream.close(http2.constants.NGHTTP2_CANCEL);
  await cancelled;

  relay.tunnels[0].socket.destroy();
  await new Promise<void>((resolve) => { const timer = setInterval(() => { if (client.status() === 'connecting') { clearInterval(timer); resolve(); } }, 5); });
  const next = timers.filter((timer) => !timer.cleared).at(-1)!;
  assert.equal(next.ms, relayDelay(0, () => 0.5), 'the first wait after a drop');
  next.run();
  await new Promise<void>((resolve) => { const timer = setInterval(() => { if (relay.tunnels.length === 2 && client.status() === 'connected') { clearInterval(timer); resolve(); } }, 5); });

  client.stop();
  assert.equal(client.status(), 'off');
});

test('a refused sign-in is not a failure of the interface: the client stays connecting and tries again', async (t) => {
  const folder = await mkdtemp(join(tmpdir(), 'dudu-relay-client-'));
  t.after(() => rm(folder, { recursive: true, force: true }));
  const refuser = http.createServer((_request, response) => { response.writeHead(404); response.end(); });
  refuser.on('upgrade', (_request, socket) => socket.end('HTTP/1.1 429 Too Many Requests\r\nretry-after: 60\r\ncontent-length: 0\r\nconnection: close\r\n\r\n'));
  await new Promise<void>((resolve) => refuser.listen(0, '127.0.0.1', resolve));
  t.after(async () => { refuser.closeAllConnections(); await new Promise((resolve) => refuser.close(resolve)); });
  const timers: { ms: number }[] = [];
  const client = createRelayClient({
    folder, server: `http://127.0.0.1:${(refuser.address() as any).port}`, forwardPort: () => 1, watch: false, random: () => 0.999999,
    setTimer: (_run: () => void, ms: number) => { timers.push({ ms }); return { unref() {} }; }, clearTimer: () => {},
  });
  t.after(() => client.close());
  client.start();
  await new Promise<void>((resolve) => { const timer = setInterval(() => { if (timers.length) { clearInterval(timer); resolve(); } }, 5); });
  assert.equal(client.status(), 'connecting');
  assert.equal(timers[0].ms, 1000);
});

test('an address that says nothing about the way to the Internet is not a change of network, so the tunnel to Relay is not reopened for it', () => {
  const at = (address: string, internal = false) => ({ address, internal, family: address.includes(':') ? 'IPv6' : 'IPv4' });
  const home = { lo0: [at('127.0.0.1', true), at('::1', true)], en0: [at('192.168.1.20'), at('fe80::1c2:3'), at('2409:8a28:1:2::5')] };
  // The tunnel of a plugged-in iPhone (unique-local fd.. address), AWDL, a self-assigned address and the network of a virtual machine or a container (bridge100: a private address of its own and a
  // unique-local one) come and go while the way out stays the same.
  const noise = { ...home, utun4: [at('fe80::2'), at('fd9c:44b8:3e1::1')], awdl0: [at('fe80::3')], en5: [at('169.254.7.7')], utun5: [at('fc00::9')],
    bridge100: [at('192.168.64.1'), at('fda1:599:367b:b295::1')], docker0: [at('172.17.0.1')] };
  assert.equal(networkSignature(noise), networkSignature(home));
  // Another address on the real interface, or a VPN with a routable address of its own, is a change.
  assert.notEqual(networkSignature({ ...home, en0: [at('10.0.0.7')] }), networkSignature(home));
  assert.notEqual(networkSignature({ ...home, utun3: [at('100.101.102.103')] }), networkSignature(home));
});
