import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test, { mock } from 'node:test';
import { createBoardChanges, pushesDirectly, pushesThroughRelay, RELAY_BOARD_GAP_MS } from '../host/native-board-changes.mjs';
import { INTAKE_PREFIX, isIntakeSession } from '../host/assistant/home/intake-session.mjs';
import { createNativeServer } from '../host/native-server.mjs';
import { createPairingStore } from '../host/pairing-devices.mjs';
import { understands } from '../host/native-client.mjs';
import { createDuduControl } from '../host/dudu-control.mjs';
import { applyListDelta } from '../host/native-list-delta.mjs';

const API = '/api/v1';

test('the event response carries changed rows for subscribed lists and a missed event can be recovered by version', async (t) => {
  const folder = await mkdtemp(join(tmpdir(), 'dudu-list-events-'));
  let board = [{ id: 'a', title: 'first' }, { id: 'b', title: 'second' }];
  let inbox = [{ id: 1, title: 'first' }, { id: 2, title: 'second' }];
  const sessions = [{ sessionId: 'live', title: 'one', providerId: 'codex', updatedAt: 1 }];
  const control = await createDuduControl({
    folder, host: '127.0.0.1', port: 0,
    rpc: {
      async call(_channel: string, method: string) {
        return method === 'session/list' ? { items: sessions } : {};
      },
      async *open() { yield { type: 'baseline', value: { items: [] } }; },
    },
    board: {
      home: { list: () => ({ outcome: 'success', conversations: board, pins: [] }) },
      inbox: () => ({ outcome: 'success', items: inbox, unreadCount: 1 }),
    },
  });
  t.after(async () => { await control.close(); await rm(folder, { recursive: true, force: true }); });
  async function phone(capabilities: string[]) {
    const token = new URL((await control.devices.issue({ address: control.server.address })).url).searchParams.get('pair');
    const post = async (path: string, body: unknown) => (await fetch(`${control.server.address}${API}${path}`, {
      method: 'POST', headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' }, body: JSON.stringify(body),
    })).json();
    assert.equal((await post('/connect', { capabilities })).type, 'ready');
    return {
      read: async (method: string, params: object) => {
        const reply = await post('/request', { id: randomUUID(), method, params });
        assert.equal(reply.ok, true, JSON.stringify(reply));
        return reply.result;
      },
      events: (cursor = 0) => post('/events', { cursor, waitMs: 0 }),
    };
  }
  const modern = await phone(['board.push', 'board.version', 'board.delta', 'sessions.version', 'sessions.archived', 'sessions.delta', 'inbox.version', 'lists.push']);
  const old = await phone(['board.push']);
  const filters = { tab: 'all', layout: 'chat', filterData: true };
  const first = await modern.read('board.list', filters);
  const firstSessions = await modern.read('session.list', {});
  const firstInbox = await modern.read('inbox.list', { tab: 'todo' });

  // Reordering unchanged board rows must also be represented, even when none of their fields changes.
  board = [board[1], board[0]];
  sessions[0].title = 'renamed';
  inbox = [inbox[0], { id: 2, title: 'revised' }];
  control.server.broadcast('board.changed', { revision: 1 });
  control.server.broadcast('board.changed', { revision: 2 });
  control.server.broadcast('inbox.changed', { revision: 1 }, (connection: any) => understands(connection.client, 'lists.push'));
  const batch = await modern.events();
  assert.equal(batch.events.length, 2);
  const updates = batch.events[0].params.updates;
  const inboxUpdates = batch.events[1].params.updates;
  assert.equal(updates.board.delta.base, first.version);
  assert.equal(updates.board.delta.upserts.length, 1);
  assert.equal(updates.board.conversations, undefined);
  assert.deepEqual(applyListDelta(first.conversations, updates.board.delta), board);
  assert.equal(updates.sessions.delta.base, firstSessions.version);
  assert.deepEqual(updates.sessions.delta.upserts.map((entry: any) => entry.row.title), ['renamed']);
  assert.equal(inboxUpdates.todo.delta.base, firstInbox.version);
  assert.deepEqual(applyListDelta(firstInbox.items, inboxUpdates.todo.delta), inbox);
  assert.equal(inboxUpdates.done, undefined);
  assert.deepEqual((await old.events()).events.map((event: any) => event.params), [{ revision: 2 }]);
  assert.ok(Array.isArray(await old.read('session.list', { archived: false })));

  board = [{ ...board[0], title: 'changed again' }, board[1]];
  control.server.broadcast('board.changed', { revision: 3 });
  const next = (await modern.events(batch.cursor)).events[0].params.updates.board;
  assert.equal(next.delta.base, updates.board.version);
  const recovered = await modern.read('board.list', { ...filters, known: first.version });
  assert.deepEqual(applyListDelta(first.conversations, recovered.delta), board);
});

test('a burst of changes is one event, two events are never closer than the gap, and a session that moved nothing says nothing', () => {
  mock.timers.enable({ apis: ['setTimeout'] });
  try {
    let clock = 0;
    const sent: number[] = [];
    let invalidations = 0;
    const changes = createBoardChanges({
      invalidate: () => { invalidations++; },
      send: (revision) => sent.push(revision), now: () => clock,
    });
    changes.changed(); changes.changed(); changes.changed();
    assert.equal(invalidations, 3, 'reads can pick up each mutation before the coalesced notification');
    mock.timers.tick(119);
    assert.deepEqual(sent, [], 'the first change waits a moment so that the ones after it are the same event');
    clock = 120; mock.timers.tick(1);
    assert.deepEqual(sent, [1]);
    clock = 130; changes.changed();
    mock.timers.tick(389);
    assert.deepEqual(sent, [1], 'the next event keeps the minimum gap after the last');
    clock = 520; mock.timers.tick(1);
    assert.deepEqual(sent, [1, 2]);

    const attention = (seq: number, pending?: number) => ({ seq, through: seq, ...(pending === undefined ? {} : { pending: { seq: pending } }) });
    changes.sessionChanged('a', attention(5));
    mock.timers.tick(1000);
    assert.equal(sent.length, 3, 'a session seen for the first time is a change');
    changes.sessionChanged('a', attention(5));
    mock.timers.tick(1000);
    assert.equal(sent.length, 3, 'the same published state again changes nothing a phone shows');
    changes.sessionChanged('a', attention(5, 6));
    mock.timers.tick(1000);
    assert.equal(sent.length, 4, 'an answer waiting for its turn to end is a change');
    changes.close();
    changes.changed(); mock.timers.tick(1000);
    assert.equal(sent.length, 4, 'nothing is sent once it is closed');
  } finally { mock.timers.reset(); }
});

test('what happens in a collector\'s own conversation is never told as a change: the board does not show it, and every collection used to wake the phone', () => {
  mock.timers.enable({ apis: ['setTimeout'] });
  try {
    const sent: number[] = [];
    const changes = createBoardChanges({ send: (revision) => sent.push(revision), shown: (id) => !isIntakeSession(id) });
    const attention = (seq: number) => ({ seq, through: seq });
    changes.sessionChanged(`${INTAKE_PREFIX}one`, attention(5));
    changes.sessionChanged(`${INTAKE_PREFIX}one`, attention(6));
    mock.timers.tick(1000);
    assert.deepEqual(sent, [], 'the turns of a collection change nothing a phone shows');
    changes.sessionChanged('dudu-assistant-0000conversation', attention(1));
    mock.timers.tick(1000);
    assert.deepEqual(sent, [1], 'the conversation with 嘟嘟 is still told');
    changes.close();
  } finally { mock.timers.reset(); }
});

test('"the board changed" goes only to a phone that declared it understands that, and a phone that has not read the last one is not given two', async (t) => {
  const folder = await mkdtemp(join(tmpdir(), 'dudu-board-push-'));
  const pairingStore = await createPairingStore({ folder });
  const server = await createNativeServer({ host: '127.0.0.1', port: 0, computer: { id: 'private-id', name: 'Private Host' }, pairingStore, dispatch: async () => ({}) });
  t.after(async () => { await server.close(); await pairingStore.close(); await rm(folder, { recursive: true, force: true }); });
  const tokenOf = async () => new URL((await pairingStore.issue({ address: server.address })).url).searchParams.get('pair');
  const post = (token: string, path: string, body?: unknown) => fetch(`${server.address}${API}${path}`, {
    method: 'POST', headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' }, ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
  const modern = await tokenOf();
  const baseline = await tokenOf();
  assert.equal((await post(modern, '/connect', { app: { platform: 'ios', build: 150 }, capabilities: ['board.push'] })).status, 200);
  assert.equal((await post(baseline, '/connect')).status, 200); // build 143 says nothing
  const events = async (token: string) => (await (await post(token, '/events', { cursor: 0, waitMs: 0 })).json()).events;

  const accepts = (connection: any) => understands(connection.client, 'board.push');
  server.broadcast('board.changed', { revision: 1 }, accepts);
  server.broadcast('board.changed', { revision: 2 }, accepts);
  server.broadcast('board.changed', { revision: 3 }, accepts);
  assert.deepEqual((await events(modern)).map((event: any) => [event.topic, event.params.revision]), [['board.changed', 3]]);
  assert.deepEqual(await events(baseline), [], 'an app that said nothing is answered as before: no new topic');
});

test('a phone that comes through Relay is told the board changed in its own, slower rhythm, and a phone on the ordinary address in the old one', async (t) => {
  const folder = await mkdtemp(join(tmpdir(), 'dudu-board-push-relay-'));
  const pairingStore = await createPairingStore({ folder });
  const server = await createNativeServer({ host: '127.0.0.1', port: 0, computer: { id: 'private-id', name: 'Private Host' }, pairingStore, dispatch: async () => ({}) });
  const relayPort = await server.startRelayListener();
  t.after(async () => { await server.close(); await pairingStore.close(); await rm(folder, { recursive: true, force: true }); });
  const tokenOf = async () => new URL((await pairingStore.issue({ address: server.address })).url).searchParams.get('pair');
  const post = (base: string, token: string, path: string, body?: unknown) => fetch(`${base}${API}${path}`, {
    method: 'POST', headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' }, ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
  const home = await tokenOf();
  const away = await tokenOf();
  const declared = { app: { platform: 'ios', build: 150 }, capabilities: ['board.push', 'relay'] };
  assert.equal((await post(server.address, home, '/connect', declared)).status, 200);
  assert.equal((await post(`http://127.0.0.1:${relayPort}`, away, '/connect', declared)).status, 200);
  const events = async (base: string, token: string) => (await (await post(base, token, '/events', { cursor: 0, waitMs: 0 })).json()).events.map((event: any) => [event.topic, event.params.revision]);

  server.broadcast('board.changed', { revision: 1 }, pushesDirectly);
  assert.deepEqual(await events(server.address, home), [['board.changed', 1]]);
  assert.deepEqual(await events(`http://127.0.0.1:${relayPort}`, away), [], 'the one through Relay is not told in the quick rhythm');
  server.broadcast('board.changed', { revision: 2 }, pushesThroughRelay);
  assert.deepEqual(await events(`http://127.0.0.1:${relayPort}`, away), [['board.changed', 2]]);
  assert.deepEqual(await events(server.address, home), [['board.changed', 1]], 'and the one on the ordinary address is not told in the slow one');
  assert.ok(RELAY_BOARD_GAP_MS >= 1000, 'the slow rhythm is slower than the quick one');
});
