import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import test from 'node:test';
import { COMPACT_TOOL_REFERENCES, CONVERSATION_SYNC, createConversationSync } from '../host/native-conversation-sync.mjs';
import { createNativeServer } from '../host/native-server.mjs';

test('the watched conversation replays an unacknowledged message change and resets a disjoint window', async (t) => {
  const watchId = randomUUID();
  const first = { id: 'first', seq: 8, text: 'Previous message' };
  const reply = { id: 'reply', seq: 12, text: 'New reply' };
  let current = { session: { id: 'session' }, transcript: {
    synchronized: true, entries: [first], beforeSeq: 5, throughSeq: 8, hasMore: true,
    turns: [], tools: {}, live: { id: 'attempt', text: 'Writing' } as { id: string, text: string } | undefined,
  } };
  const sync = createConversationSync(watchId, current, undefined, () => current);
  const token = 't'.repeat(43);
  const server = await createNativeServer({
    host: '127.0.0.1', port: 0, computer: { id: 'computer', name: 'Computer' },
    pairingStore: { authenticate: async (value) => value === token ? 'phone' : undefined, proof: () => '' },
    capabilities: [CONVERSATION_SYNC, COMPACT_TOOL_REFERENCES],
    async dispatch(_method, _params, connection) {
      connection.nativeConversationSync = sync;
      return sync.initial;
    },
  });
  t.after(() => server.close());
  async function post(route: string, body: object) {
    const response = await fetch(`${server.address}/api/v1/${route}`, {
      method: 'POST', headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
      body: JSON.stringify(body),
    });
    assert.equal(response.status, 200);
    return response.json();
  }
  const poll = (conversationCursor: string) => post('events', { cursor: 0, waitMs: 0, conversationCursor });
  assert.ok(!(await post('connect', {})).capabilities.includes(CONVERSATION_SYNC));
  assert.ok((await post('connect', { capabilities: [CONVERSATION_SYNC] })).capabilities.includes(CONVERSATION_SYNC));
  assert.ok(!(await post('connect', { capabilities: [CONVERSATION_SYNC] })).capabilities.includes(COMPACT_TOOL_REFERENCES));
  assert.ok((await post('connect', { capabilities: [CONVERSATION_SYNC, COMPACT_TOOL_REFERENCES] }))
    .capabilities.includes(COMPACT_TOOL_REFERENCES));
  const initial = (await post('request', { id: randomUUID(), method: 'session.watch', params: { id: 'session', watchId } })).result;
  const start = initial.conversationCursor;
  assert.equal((await poll(start)).conversation, undefined);

  current = { ...current, transcript: { ...current.transcript, live: { id: 'attempt', text: 'Writing more' } } };
  sync.changed();
  const writing = (await poll(start)).conversation;
  assert.deepEqual(writing.transcript.entries, []);
  assert.deepEqual(writing.transcript.live, { id: 'attempt', textAppend: ' more' });

  current = { ...current, transcript: { ...current.transcript, throughSeq: 12, entries: [first, reply], live: undefined } };
  sync.changed();
  assert.deepEqual((await poll(start)).conversation, writing, 'a lost poll can be replayed before advancing to newer messages');
  const appended = (await poll(writing.conversationCursor)).conversation;
  assert.equal(appended.syncBase, writing.conversationCursor);
  assert.deepEqual(appended.transcript.entries, [reply]);
  assert.equal(appended.transcript.live, undefined);
  assert.equal((await poll(appended.conversationCursor)).conversation, undefined);
  const resumed = createConversationSync(randomUUID(), current, 8, () => current).initial;
  assert.equal(resumed.transcript.incremental, true);
  assert.deepEqual(resumed.transcript.entries, [reply], 'a new watch continues from cached message coverage');
  const anchored = createConversationSync(randomUUID(), current, 12, () => current, 12).initial;
  assert.deepEqual(anchored.transcript.entries, [reply], 'an exact opening message also survives the resume cut');

  current = { ...current, transcript: { ...current.transcript, beforeSeq: 40, throughSeq: 50,
    entries: [{ id: 'latest', seq: 50, text: 'After a long disconnect' }] } };
  sync.changed();
  const fresh = (await poll(appended.conversationCursor)).conversation;
  assert.equal(fresh.transcript.incremental, undefined);
  assert.equal(fresh.transcript.beforeSeq, 40);
  assert.deepEqual((await poll(start)).conversation, { syncBase: start, reset: true });
});

test('compact live tool summaries send only calls that changed while older sync clients keep complete calls', () => {
  const watchId = randomUUID();
  const calls = Array.from({ length: 20 }, (_, index) => ({
    id: `call-${index}`, name: 'bash', activity: 'commands', detail: `Run task ${index}`, status: 'running',
  }));
  let current = { session: { id: 'session' }, transcript: {
    synchronized: true, entries: [], turns: [], tools: {}, beforeSeq: 0, throughSeq: 0,
    live: { id: 'live', text: 'Checking', calls },
  } };
  const compact = createConversationSync(watchId, current, undefined, () => current, undefined,
    { compactToolReferences: true });
  const legacyWatchId = randomUUID();
  const legacy = createConversationSync(legacyWatchId, current, undefined, () => current);
  current = { ...current, transcript: { ...current.transcript, live: { ...current.transcript.live, text: 'Checking more' } } };
  compact.changed();
  const compactTextUpdate = compact.poll(compact.initial.conversationCursor);
  assert.equal(compactTextUpdate.transcript.live.calls, undefined);
  assert.deepEqual(compactTextUpdate.transcript.live.callsDelta, { upsert: [], removed: [] });
  assert.equal(compactTextUpdate.transcript.live.textAppend, ' more');

  legacy.changed();
  const oldReply = legacy.poll(legacy.initial.conversationCursor);
  assert.equal(oldReply.transcript.live.calls.length, calls.length);
  assert.equal(oldReply.transcript.live.callsDelta, undefined);
  assert.ok(Buffer.byteLength(JSON.stringify(oldReply.transcript.live))
    - Buffer.byteLength(JSON.stringify(compactTextUpdate.transcript.live)) > 500);

  const updatedFirst = { ...calls[0], status: 'done' };
  current = { ...current, transcript: { ...current.transcript, live: {
    ...current.transcript.live, calls: [updatedFirst, ...calls.slice(1)],
  } } };
  compact.changed();
  const statusUpdate = compact.poll(compactTextUpdate.conversationCursor);
  assert.deepEqual(statusUpdate.transcript.live.callsDelta, { upsert: [updatedFirst], removed: [] });

  current = { ...current, transcript: { ...current.transcript, live: {
    ...current.transcript.live, calls: [updatedFirst, ...calls.slice(1, -1)],
  } } };
  compact.changed();
  const removal = compact.poll(statusUpdate.conversationCursor);
  assert.deepEqual(removal.transcript.live.callsDelta, { upsert: [], removed: ['call-19'] });
});

test('resume includes tool status changes from results after the cached cursor', () => {
  const cached = { session: { id: 'session' }, transcript: {
    synchronized: true, beforeSeq: 0, throughSeq: 8,
    entries: [{ id: 'message', seq: 2, type: 'assistant', calls: [{ id: 'call', seq: 3, status: 'running' }] }],
    turns: [],
  } };
  const current = { session: { id: 'session' }, transcript: {
    synchronized: true, beforeSeq: 8, throughSeq: 10, entries: [],
    tools: {
      'old-call': { seq: 2, resultSeq: 3, status: 'done' },
      call: { seq: 3, resultSeq: 10, status: 'error' },
    },
    turns: [],
  } };
  const sync = createConversationSync(randomUUID(), current, cached.transcript.throughSeq, () => current, undefined,
    { compactToolReferences: true });

  assert.deepEqual(sync.initial.transcript.entries, []);
  assert.deepEqual(sync.initial.transcript.tools, { call: { seq: 3, resultSeq: 10, status: 'error' } });
});
