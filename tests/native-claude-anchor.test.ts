import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { findClaudeAnchor } from '../host/providers/native/claude-anchor.mjs';
import { readClaudeHistory } from '../host/providers/native/claude-history.mjs';
import { createLinkStore, createNativeSessions } from '../host/providers/native/index.mjs';

// A transcript written the way Claude Code writes one: a prompt, its replies, an input typed while Claude works, and the next prompt.
const prompt = (uuid: string, parentUuid: string | null, text: string) => ({
  type: 'user', uuid, parentUuid, timestamp: '2026-12-09T10:00:00.000Z', cwd: '/work', message: { role: 'user', content: text },
});
const reply = (uuid: string, parentUuid: string, text: string, id: string) => ({
  type: 'assistant', uuid, parentUuid, timestamp: '2026-12-09T10:00:05.000Z',
  message: { id, role: 'assistant', model: 'claude-test', content: [{ type: 'text', text }], stop_reason: 'end_turn' },
});
const queued = (uuid: string, parentUuid: string, text: string) => ({
  type: 'attachment', uuid, parentUuid, timestamp: '2026-12-09T10:00:06.000Z', attachment: { type: 'queued_command', prompt: text },
});

function transcript(records: object[]) {
  const dir = mkdtempSync(join(tmpdir(), 'dudu-claude-anchor-'));
  const file = join(dir, 'conversation.jsonl');
  const text = records.map((record) => JSON.stringify(record)).join('\n') + '\n';
  writeFileSync(file, text);
  // The byte position where the record with this index starts.
  const startOf = (index: number) => Buffer.byteLength(records.slice(0, index).map((record) => JSON.stringify(record)).join('\n') + (index ? '\n' : ''));
  return { file, dir, startOf };
}

test('the last imported message is found from the end of the transcript, and reading starts at the turn it belongs to', async (t) => {
  const { file, dir, startOf } = transcript([
    prompt('u1', null, 'first'), reply('a1', 'u1', 'one', 'm1'),
    prompt('u2', 'a1', 'second'), reply('a2', 'u2', 'two', 'm2'),
    prompt('u3', 'a2', 'third'), reply('a3', 'u3', 'three', 'm3'),
  ]);
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const found: any = await findClaudeAnchor({ file, uuid: 'u2' });
  assert.equal(found.found, true);
  assert.equal(found.offset, startOf(2));
  const full: any = await readClaudeHistory({ file, id: 'session' });
  const rest: any = await readClaudeHistory({ file, id: 'session', from: found.offset });
  assert.equal(rest.partial, true);
  assert.deepEqual(rest.turns.map((turn: any) => turn.prompt), ['second', 'third']);
  assert.deepEqual(rest.turns.map((turn: any) => turn.id), full.turns.slice(1).map((turn: any) => turn.id), 'the same turns the whole read gives');
});

test('an input typed while Claude works is found, and the turn it was given to is where reading starts', async (t) => {
  const { file, dir, startOf } = transcript([
    prompt('u1', null, 'first'), reply('a1', 'u1', 'one', 'm1'),
    prompt('u2', 'a1', 'second'), reply('a2', 'u2', 'two', 'm2'),
    queued('q1', 'a2', 'and also this'), reply('a3', 'q1', 'three', 'm3'),
  ]);
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const found: any = await findClaudeAnchor({ file, uuid: 'q1' });
  assert.equal(found.found, true);
  assert.equal(found.anchor.kind, 'input');
  assert.equal(found.turnUuid, 'u2');
  assert.equal(found.offset, startOf(2));
});

test('the search stops at its limit and says so, without reading further back', async (t) => {
  const { file, dir } = transcript([
    prompt('u1', null, 'first'), reply('a1', 'u1', 'one', 'm1'),
    prompt('u2', 'a1', 'second'), reply('a2', 'u2', 'two', 'm2'),
  ]);
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const found: any = await findClaudeAnchor({ file, uuid: 'u1', limit: 64 });
  assert.equal(found.found, false);
  assert.equal(found.reason, 'anchor-not-found');
  assert.ok(found.scanned <= 64, 'never reads past its limit');
});

test('a prompt that rewinds to a message before the part that was read is refused rather than placed wrongly', async (t) => {
  const { file, dir } = transcript([
    prompt('u1', null, 'first'), reply('a1', 'u1', 'one', 'm1'),
    prompt('u2', 'a1', 'second'), reply('a2', 'u2', 'two', 'm2'),
    prompt('u3', 'u1', 'back to the start'), reply('a3', 'u3', 'three', 'm3'),
  ]);
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const found: any = await findClaudeAnchor({ file, uuid: 'u2' });
  await assert.rejects(readClaudeHistory({ file, id: 'session', from: found.offset }), { code: 'CLAUDE_REWIND_OUTSIDE' });
  const full: any = await readClaudeHistory({ file, id: 'session' });
  assert.deepEqual(full.turns.map((turn: any) => turn.prompt), ['first', 'back to the start'], 'the whole read places the rewind');
});

for (const indexed of [false, true]) test(`large Claude synchronization appends only the new turn (${indexed ? 'indexed' : 'legacy'} storage)`, async (t) => {
  const base = mkdtempSync(join(tmpdir(), 'dudu-claude-sync-'));
  t.after(() => rmSync(base, { recursive: true, force: true }));
  const sid = '11111111-2222-3333-4444-555555555555';
  const projects = join(base, 'projects', 'app');
  mkdirSync(projects, { recursive: true });
  const file = join(projects, `${sid}.jsonl`);
  const write = (records: object[]) => writeFileSync(file, records.map((record) => JSON.stringify(record)).join('\n') + '\n');
  write([prompt('u1', null, 'first'), reply('a1', 'u1', 'one', 'm1'), prompt('u2', 'a1', 'second'), reply('a2', 'u2', 'two', 'm2')]);
  // A fake DSH: the session log is kept in memory, and is what the synchronization reads and appends to.
  const stored = new Map<string, { header: any; events: any[] }>();
  const pendingReads: Array<[number, number]> = [];
  let advanceBeforeWrite = indexed;
  const handleFor = (entry: { events: any[] }) => ({
    read: async (start: number, length: number) => {
      if (indexed) {
        assert.ok(Number.isSafeInteger(start) && length <= 128, 'only bounded ranges are read');
        pendingReads.push([start, length]);
      }
      return { events: entry.events.slice(start, start + length) };
    },
    append: async (events: any[]) => {
      assert.equal(events[0]?.seq, entry.events.length);
      entry.events.push(...events);
    },
    flush: async () => {},
    close: async () => {},
  });
  const store = {
    stat: async (sessionId: string) => {
      const entry = stored.get(sessionId);
      return entry && { header: entry.header, revision: String(entry.events.length), ...(indexed ? { eventCount: entry.events.length } : {}) };
    },
    create: async (header: any) => {
      const entry = { header, events: [] as any[] };
      stored.set(header.id, entry);
      return { append: async (events: any[]) => { entry.events.push(...events); }, flush: async () => {}, close: async () => {} };
    },
    open: async (sessionId: string) => {
      assert.equal(indexed, false, 'an indexed synchronization never opens the complete DSH journal');
      const entry = stored.get(sessionId)!;
      return { ...handleFor(entry), read: async () => ({ events: [...entry.events] }) };
    },
    ...(indexed ? {
      openAtRevision: async (sessionId: string, access: string, revision: string) => {
        const entry = stored.get(sessionId)!;
        if (access === 'write' && advanceBeforeWrite) {
          advanceBeforeWrite = false;
          entry.events.push({ type: 'session/title', seq: entry.events.length, time: Date.now(), data: { title: 'concurrent rename' } });
        }
        return String(entry.events.length) === revision ? handleFor(entry) : undefined;
      },
    } : {}),
  };
  const query = { readSession: async (sessionId: string) => {
    assert.equal(indexed, false, 'anchor lookup does not observe the complete DSH journal');
    return { header: stored.get(sessionId)!.header, events: [...stored.get(sessionId)!.events] };
  } };
  const registry = { create: async (path: string) => ({ id: 'ws-1', path, attachSession: async () => {} }) };
  const links = await createLinkStore(join(base, 'state'));
  t.after(async () => { await links.flush(); });
  const driver = { listModels: async () => [], resolveModel: async () => ({ reasoning: { defaultEffort: 'medium' } }) };
  const source = { id: 'claude', name: 'Claude', route: 'claude', driver };
  // hugeBytes: 1, so this small transcript counts as large and takes the path a real large one does.
  const service = createNativeSessions({ sources: () => [source], links, claude: { root: join(base, 'projects') }, persistence: () => store, workspaces: () => registry, query: () => query, hugeBytes: 1 });
  t.after(async () => { await service.close(); });
  const warnings: string[] = [];
  const warn = console.warn;
  console.warn = (message: unknown) => { warnings.push(String(message)); };
  t.after(() => { console.warn = warn; });
  const loaded: any = await service.load({ provider: 'claude', id: sid });
  await links.flush();
  const imported = (events: any[]) => events.filter((event) => event.type === 'user/message').map((event) => event.data.id);
  const entry = stored.get(loaded.sessionId)!;
  assert.ok(imported(entry.events).includes(`dudu-native:claude:${sid}:u2`));
  if (indexed) {
    const prefixLength = 500;
    entry.events = [
      ...Array.from({ length: prefixLength }, (_, seq) => ({ type: 'session/title', seq, time: 0, data: { title: 'older' } })),
      ...entry.events.map(event => ({ ...event, seq: event.seq + prefixLength,
        ...(event.sourceEventSeqs ? { sourceEventSeqs: event.sourceEventSeqs.map((seq: number) => seq + prefixLength) } : {}),
      })),
    ];
  }
  // Claude Code writes two more messages to the same conversation.
  write([prompt('u1', null, 'first'), reply('a1', 'u1', 'one', 'm1'), prompt('u2', 'a1', 'second'), reply('a2', 'u2', 'two', 'm2'),
    prompt('u3', 'a2', indexed ? 'second' : 'third'), reply('a3', 'u3', 'three', 'm3')]);
  if (indexed) {
    const raced = await service.sync({ sessionIds: [loaded.sessionId], fresh: true });
    assert.deepEqual(raced.updated, []);
    assert.ok(!imported(entry.events).includes(`dudu-native:claude:${sid}:u3`));
  }
  const result: any = await service.sync({ sessionIds: [loaded.sessionId], fresh: indexed });
  assert.deepEqual(result.updated, [loaded.sessionId]);
  const after = imported(stored.get(loaded.sessionId)!.events);
  assert.ok(after.includes(`dudu-native:claude:${sid}:u3`), 'the new turn is written');
  assert.equal(after.filter((id) => id === `dudu-native:claude:${sid}:u2`).length, 1, 'the message already there is not written again');
  if (indexed) assert.ok(pendingReads.length > 0 && pendingReads.every(([start]) => start > 0));
  assert.ok(warnings.some((line) => line.includes('Claude sync of a large transcript') && line.includes('searched')), 'the synchronization says how much it read');
});

test('large Claude sync scans live sessions via eventAt without observeSession and keeps no-imported-message put off while transcript grows', async (t) => {
  const base = mkdtempSync(join(tmpdir(), 'dudu-claude-live-scan-'));
  t.after(() => rmSync(base, { recursive: true, force: true }));
  const sid = '22222222-3333-4444-5555-666666666666';
  const projects = join(base, 'projects', 'app');
  mkdirSync(projects, { recursive: true });
  const file = join(projects, `${sid}.jsonl`);
  const write = (records: object[]) => writeFileSync(file, records.map((record) => JSON.stringify(record)).join('\n') + '\n');
  write([prompt('u1', null, 'first'), reply('a1', 'u1', 'one', 'm1')]);
  const liveEvents = [
    { seq: 0, type: 'turn/start', time: 1, data: { turn: 1 } },
    { seq: 1, type: 'user/message', time: 2, surfaceOp: 'append', data: { id: 'dsh-user-1', source: { kind: 'user' }, content: [{ type: 'text', text: 'first' }] } },
  ];
  let eventReads = 0;
  const liveSession = {
    id: 'session-live-1',
    header: { id: 'session-live-1', cwd: '/work' },
    get seq() { return liveEvents.length; },
    eventAt(index: number) { eventReads++; return liveEvents[index]; },
  };
  let clock = 1_000_000;
  const links = await createLinkStore(join(base, 'state'));
  links.record({ route: 'claude', nativeSessionId: sid, sessionId: liveSession.id });
  await links.flush();
  const source = { id: 'claude', name: 'Claude', route: 'claude', driver: { listModels: async () => [], resolveModel: async () => ({}) } };
  const service = createNativeSessions({
    sources: () => [source], links, claude: { root: join(base, 'projects') },
    persistence: () => ({ stat: async () => ({ header: liveSession.header, revision: 'r1' }) }),
    workspaces: () => ({ create: async () => ({ id: 'ws', attachSession: async () => {} }) }),
    agents: () => ({ get: (id: string) => id === liveSession.id ? { status: 'idle', session: liveSession } : undefined }),
    sessions: () => ({ get: (id: string) => id === liveSession.id ? liveSession : undefined }),
    query: () => ({
      observeSession() { assert.fail('live large-transcript anchor lookup must not call observeSession'); },
      readSession() { assert.fail('live large-transcript anchor lookup must not call readSession'); },
    }),
    now: () => clock,
    hugeBytes: 1,
  });
  t.after(async () => { await service.close(); });
  const warn = console.warn;
  console.warn = () => {};
  t.after(() => { console.warn = warn; });

  const first: any = await service.sync({ sessionIds: [liveSession.id] });
  assert.deepEqual(first.updated, []);
  assert.equal(eventReads, liveEvents.length);

  // Growing the active transcript must not re-scan a permanently non-imported session until fresh or expiry.
  write([prompt('u1', null, 'first'), reply('a1', 'u1', 'one', 'm1'), prompt('u2', 'a1', 'second'), reply('a2', 'u2', 'two', 'm2')]);
  clock += 60_000;
  await service.sync({ sessionIds: [liveSession.id] });
  assert.equal(eventReads, liveEvents.length, 'sticky refusal avoids re-scanning on every turn');

  // An explicit refresh still re-checks immediately.
  await service.sync({ sessionIds: [liveSession.id], fresh: true });
  assert.equal(eventReads, liveEvents.length * 2);
});
