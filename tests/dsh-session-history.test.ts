import assert from 'node:assert/strict';
import test from 'node:test';
import { canReadSessionHistory, readSessionHistory, scanSessionHistory } from '../host/dsh-session-history.mjs';

const header = { id: 'session-1', cwd: '/work', createdAt: 1000 };
const events = [{ seq: 0, type: 'session/title', data: { title: 'Saved work' }, time: 1000 }];

test('session history uses the new query service with its receiver and normalizes its header', async () => {
  const query = {
    async readSession(...args: unknown[]) {
      assert.equal(this, query);
      assert.deepEqual(args, ['session-1'], 'the new API does not accept a signal');
      return { session: header, inheritedEventCount: 0, events };
    },
  };
  const services = { query, controller: { inspect() { assert.fail('the legacy reader must not run'); } } };
  assert.equal(canReadSessionHistory(services), true);
  const result = await readSessionHistory(services, 'session-1', new AbortController().signal);
  assert.equal(result.header, header);
  assert.equal(result.meta, header);
  assert.equal(result.session, header);
  assert.equal(result.events, events);
  assert.equal(result.inheritedEventCount, 0);
});

test('immutable observations share complete history without detached replay copies and release their lease', async () => {
  const message = Object.freeze({ content: Object.freeze([{ type: 'text', text: 'tool output' }]) });
  const snapshot = Object.freeze([
    ...events,
    Object.freeze({ seq: 1, type: 'tool/result', data: Object.freeze({ message }), time: 1001 }),
  ]);
  const signal = new AbortController().signal;
  let disposed = 0;
  const query = {
    async observeSession(id: string, options: unknown) {
      assert.equal(this, query);
      assert.equal(id, 'session-1');
      assert.deepEqual(options, { signal, projectionMode: 'none' });
      return { header, inheritedEventCount: 1, events: snapshot, [Symbol.dispose]() { disposed++; } };
    },
    readSession() { assert.fail('a mirror step must not deep-copy and replay the entire history'); },
  };
  assert.equal(canReadSessionHistory({ query: { observeSession: query.observeSession } }), true);
  const result = await readSessionHistory({ query }, 'session-1', signal);
  assert.equal(result.events, snapshot);
  assert.equal(result.events[1].data.message, message);
  assert.equal(result.meta, header);
  assert.equal(result.header, header);
  assert.equal(result.session, header);
  assert.equal(result.inheritedEventCount, 1);
  assert.equal(disposed, 1);
});

test('cold scans read persistence once without warming the full-history query cache', async () => {
  let reads = 0;
  let closes = 0;
  let stats = 0;
  const coldEvents = [...events, { seq: 1, type: 'tool/result', data: {}, time: 1001 }];
  const query = { observeSession() { assert.fail('a supported persistence read must not prepare a query snapshot'); } };
  const store = {
    identity: 'sqlite',
    async stat() { stats++; return { header, revision: 'r1', eventCount: coldEvents.length }; },
    async open(...args: unknown[]) {
      assert.deepEqual(args.slice(0, 2), ['session-1', 'read']);
      return {
        header,
        async read(offset: number, length: number, options: unknown) {
          assert.deepEqual(options, { signal: undefined });
          reads++;
          return { events: coldEvents.slice(offset, offset + length) };
        },
        async close() { closes++; },
      };
    },
  };
  const scanned = await scanSessionHistory({ id: 'session-1', persistence: store, query, visit: () => false });
  assert.equal(scanned?.source, 'prepared');
  assert.equal(scanned?.count, 2);
  assert.deepEqual([reads, closes, stats], [1, 1, 2]);
});

test('failed observations propagate their error, and reading their events always releases the lease', async () => {
  const failure = new Error('corrupt history');
  let disposed = 0;
  const query = {
    observeSession: async () => ({
      header,
      get events() { throw failure; },
      [Symbol.dispose]() { disposed++; },
    }),
    readSession() { assert.fail('a failed observation must not start another complete read'); },
  };
  await assert.rejects(readSessionHistory({ query }, 'session-1'), (error) => error === failure);
  assert.equal(disposed, 1);
  query.observeSession = async () => { throw failure; };
  await assert.rejects(readSessionHistory({ query }, 'session-1'), (error) => error === failure);
});

test('cancelling an observation stops waiting and releases a lease that arrives after cancellation', async () => {
  const pending = Promise.withResolvers<unknown>();
  const abort = new AbortController();
  let disposed = 0;
  const reading = readSessionHistory({
    query: { observeSession: () => pending.promise },
  }, 'session-1', abort.signal);
  const reason = new Error('cancelled');
  abort.abort(reason);
  await assert.rejects(reading, (error) => error === reason);
  pending.resolve({ header, events, [Symbol.dispose]() { disposed++; } });
  await pending.promise;
  assert.equal(disposed, 1);
});

for (const field of ['meta', 'header']) test(`session history falls back to legacy inspect and preserves its ${field} header`, async () => {
  const signal = new AbortController().signal;
  const controller = {
    async inspect(id: string, received: AbortSignal) {
      assert.equal(this, controller);
      assert.equal(id, 'session-1');
      assert.equal(received, signal);
      return { [field]: header, events };
    },
  };
  const services = { controller, query: {} };
  assert.equal(canReadSessionHistory(services), true);
  const result = await readSessionHistory(services, 'session-1', signal);
  assert.equal(result.header, header);
  assert.equal(result.meta, header);
  assert.equal(result.events, events);
});

test('new session-query failures propagate without falling back to another observation', async () => {
  const error = Object.assign(new Error('unreadable session'), { code: 'SESSION_QUERY_CORRUPT_SESSION' });
  await assert.rejects(readSessionHistory({
    query: { async readSession() { throw error; } },
    controller: { inspect() { assert.fail('an operational error must not select the legacy API'); } },
  }, 'session-1'), (received) => received === error);
});

test('missing history capabilities report unsupported instead of silently dropping history', async () => {
  assert.equal(canReadSessionHistory(), false);
  assert.equal(canReadSessionHistory({ query: {}, controller: { inspect: true } }), false);
  await assert.rejects(readSessionHistory({}, 'session-1'), { code: 'UNSUPPORTED' });
});

test('an already cancelled session read does not start querying history', async () => {
  const abort = new AbortController();
  const reason = new Error('cancelled before read');
  abort.abort(reason);
  await assert.rejects(readSessionHistory({
    query: { readSession() { assert.fail('a cancelled caller must not start the read'); } },
  }, 'session-1', abort.signal), (received) => received === reason);
});

test('cancelling a pending query settles the caller even though readSession has no signal parameter', async () => {
  const pending = Promise.withResolvers<unknown>();
  const abort = new AbortController();
  const reason = new Error('cancelled during read');
  const reading = readSessionHistory({ query: { readSession: () => pending.promise } }, 'session-1', abort.signal);
  abort.abort(reason);
  await assert.rejects(reading, (received) => received === reason);
  pending.reject(new Error('the underlying cold read failed later'));
  await pending.promise.catch(() => {});
});
