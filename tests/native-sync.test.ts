import { test } from 'node:test';
import assert from 'node:assert/strict';
import { nativeUpdates, createNativeSync } from '../host/providers/native/sync.mjs';
import { buildSessionEvents } from '../host/providers/native/session-events.mjs';
import { sessionInfo } from '../host/providers/native/session-info.mjs';

const turn = (prompt: string, answer: string) => ({ prompt, steps: [{ blocks: [{ type: 'text', text: answer }], calls: [] }], results: new Map() });
const history = (turns: any[]) => ({ id: 'native-1', cwd: '/work', createdAt: 1000, title: 'test', turns });
const initial = (turns: any[], route = 'claude') => buildSessionEvents({ history: history(turns), route, sessionId: 'dsh-1', model: 'test' }).events;

test('a native answer can continue within the same turn, with only new text added, across process restarts', () => {
  let events = initial([turn('question', 'First part.')]);
  const update = history([turn('question', 'First part. Now complete.')]);
  const added = nativeUpdates({ events, history: update, route: 'claude', sessionId: 'dsh-1' });
  assert.deepEqual(added.filter((event: any) => event.type === 'assistant/message').flatMap((event: any) => event.data.message.content), [{ type: 'text', text: ' Now complete.' }]);
  assert.equal(added.some((event: any) => event.type === 'user/message'), false);
  events = [...events, ...added];
  assert.deepEqual(nativeUpdates({ events, history: update, route: 'claude', sessionId: 'dsh-1' }), []);
});

test('Codex updates after turns already continued in DSH do not repeat either side of the conversation', () => {
  const turns = [turn('first', 'one'), turn('second', 'two')];
  const events = initial(turns, 'codex');
  const update = history([...turns, turn('third', 'three')]);
  const added = nativeUpdates({ events, history: update, route: 'codex', sessionId: 'dsh-1' });
  assert.deepEqual(added.filter((event: any) => event.type === 'user/message').map((event: any) => event.data.content), [[{ type: 'text', text: 'third' }]]);
  assert.equal(added.find((event: any) => event.type === 'turn/start')?.data.turn, 3);
  assert.deepEqual(nativeUpdates({ events: [...events, ...added], history: update, route: 'codex', sessionId: 'dsh-1' }), []);
});

// Codex's store keeps no item for a question of its own tool, and DSH has the call: the difference once stopped everything a terminal added afterwards.
test('a question that only DSH recorded does not stop what a terminal adds to the Codex conversation', () => {
  const asked = { prompt: 'choose', steps: [
    { blocks: [{ type: 'text', text: 'Which one?' }, { type: 'tool-call', id: 'call-1', name: 'request_user_input', arguments: '{}' }], calls: [{ id: 'call-1', name: 'request_user_input' }] },
    { blocks: [{ type: 'text', text: 'Blue it is.' }], calls: [] },
  ], results: new Map([['call-1', { output: '{}', isError: false }]]) };
  const stored = { ...asked, steps: [{ blocks: [{ type: 'text', text: 'Which one?' }], calls: [] }, asked.steps[1]], results: new Map() };
  const added = nativeUpdates({ events: initial([asked], 'codex'), history: history([stored, turn('next', 'done')]), route: 'codex', sessionId: 'dsh-1' });
  assert.deepEqual(added.filter((event: any) => event.type === 'user/message').map((event: any) => event.data.content[0].text), ['next']);
});

// A long conversation is read from its end (`partial`): its first prompt must not be matched with an earlier one that says the same.
test('a history that is only the end of a long conversation is matched against the end of what DSH has', () => {
  const events = initial([turn('x', 'one'), turn('go on', 'two'), turn('y', 'three'), turn('go on', 'four')], 'codex');
  const tail = { ...history([turn('go on', 'four'), turn('z', 'five')]), partial: true };
  const added = nativeUpdates({ events, history: tail, route: 'codex', sessionId: 'dsh-1' });
  assert.deepEqual(added.filter((event: any) => event.type === 'user/message').map((event: any) => event.data.content[0].text), ['z'], 'only what is new is added');
  assert.equal(added.find((event: any) => event.type === 'turn/start')?.data.turn, 5);
  assert.deepEqual(nativeUpdates({ events: [...events, ...added], history: tail, route: 'codex', sessionId: 'dsh-1' }), [], 'and once it is, there is nothing more to add');
  // the same two turns, read as if they were the whole conversation, are matched from the start: the first prompt finds the earlier "go on" and nothing is appended
  assert.deepEqual(nativeUpdates({ events, history: { ...tail, partial: undefined }, route: 'codex', sessionId: 'dsh-1' }), []);
});

test('repeated polling of an unfinished native turn never produces continuation turns', () => {
  const first = turn('first', 'done');
  const events = initial([first], 'codex');
  for (const text of ['Working.', 'Working. Still going.', 'Working. Still going. Almost there.']) {
    const update = history([first, { ...turn('second', text), complete: false }]);
    const updates = nativeUpdates({ events, history: update, route: 'codex', sessionId: 'dsh-1' });
    events.push(...updates);
    assert.equal(events.filter((event: any) => event.type === 'turn/start').length, 2);
    assert.equal(events.filter((event: any) => event.type === 'turn/end').length, 1);
    assert.deepEqual(nativeUpdates({ events, history: update, route: 'codex', sessionId: 'dsh-1' }), []);
  }
  const finished = history([first, { ...turn('second', 'Working. Still going. Almost there. Complete.'), complete: true }]);
  const updates = nativeUpdates({ events, history: finished, route: 'codex', sessionId: 'dsh-1' });
  assert.equal(updates.filter((event: any) => event.type === 'turn/start').length, 0);
  assert.equal(updates.filter((event: any) => event.type === 'turn/end').length, 1);
  assert.equal(updates.find((event: any) => event.type === 'turn/end')?.data.turn, 2);
  assert.deepEqual(nativeUpdates({ events: [...events, ...updates], history: finished, route: 'codex', sessionId: 'dsh-1' }), []);
});

test('mid-turn inputs and their answers append in order and are consumed on the next poll', () => {
  const first = turn('first', 'done');
  const pending = { ...turn('second', 'Checking.'), id: 'two', complete: false };
  const events = initial([first], 'codex');
  events.push(...nativeUpdates({ events, history: history([first, pending]), route: 'codex', sessionId: 'dsh-1' }));
  const supplemented = { ...pending, steps: [...pending.steps, {
    input: { id: 'supplement', prompt: 'Also check this.' }, blocks: [{ type: 'text', text: 'Following up.' }], calls: [],
  }] };
  const added = nativeUpdates({ events, history: history([first, supplemented]), route: 'codex', sessionId: 'dsh-1' });
  assert.deepEqual(added.filter((event: any) => event.type === 'user/message').map((event: any) => event.data.content[0].text), ['Also check this.']);
  assert.equal(added.some((event: any) => event.type === 'turn/start' || event.type === 'turn/end'), false);
  events.push(...added);
  assert.deepEqual(nativeUpdates({ events, history: history([first, supplemented]), route: 'codex', sessionId: 'dsh-1' }), []);
});

test('pending tools get no fabricated result and join the open turn once the real output exists', () => {
  const first = turn('first', 'done');
  const events = initial([first]);
  const working = {
    ...turn('second', 'Reading.'), id: 'two', complete: false,
    steps: [{ blocks: [{ type: 'text', text: 'Reading.' }, { type: 'tool-call', id: 'read-2', name: 'Read', arguments: '{}' }], calls: [{ id: 'read-2' }] }],
  };
  const partial = nativeUpdates({ events, history: history([first, working]), route: 'claude', sessionId: 'dsh-1' });
  events.push(...partial);
  assert.equal(partial.some((event: any) => event.type === 'tool/result' || event.type === 'turn/end'), false);
  const finished = {
    ...working, complete: true, results: new Map([['read-2', { output: 'Actual file contents.' }]]),
    steps: [...working.steps, turn('', 'Finished.').steps[0]],
  };
  const update = nativeUpdates({ events, history: history([first, finished]), route: 'claude', sessionId: 'dsh-1' });
  assert.equal(update.filter((event: any) => event.type === 'turn/start' || event.type === 'user/message').length, 0);
  assert.equal(update.filter((event: any) => event.type === 'tool/result').length, 1);
  const result = update.find((event: any) => event.type === 'tool/result')?.data;
  assert.equal(result.message.content[0].text, 'Actual file contents.');
  assert.equal(result.meta?.output, undefined, 'the content is not stored again in presentation metadata');
  assert.deepEqual(nativeUpdates({ events: [...events, ...update], history: history([first, finished]), route: 'claude', sessionId: 'dsh-1' }), []);
});

test('native observation holds one live reservation, releases on completion, and yields to new DSH input', async () => {
  const first = turn('first', 'done');
  const events = initial([first], 'codex');
  const abort = new AbortController();
  let inserted: (() => void) | undefined;
  let running: Promise<unknown> | undefined;
  let reservations = 0;
  const live = {
    status: 'idle', phase: { kind: 'idle', lastTurn: 1 },
    ctx: { on: (_name: string, fn: () => void) => { inserted = fn; return () => { inserted = undefined; }; } },
    session: {
      get seq() { return events.length; },
      append(type: string, data: any, options: any) { events.push({ seq: events.length, time: 2000 + events.length, type, data, ...options }); },
    },
    runMaintenance: (job: (signal: AbortSignal) => unknown) => {
      reservations++;
      const reserved = { ...live.phase, kind: 'maintenance' };
      live.phase = reserved;
      running = Promise.resolve(job(abort.signal)).finally(() => { live.phase = { kind: 'idle', lastTurn: reserved.lastTurn }; });
      return running;
    },
  };
  const sync = createNativeSync({
    persistence: () => ({ open() { throw new Error('the live writer is already owned'); }, flush: async () => {} }),
    controller: () => ({ inspect: async () => ({ events: [...events] }) }), agents: () => ({ get: () => live }),
  });
  const request = (turns: any[]) => ({ sessionId: 'dsh-1', route: 'codex', history: history(turns) });
  const pending = { ...turn('second', 'Working.'), id: 'two', complete: false };
  assert.equal((await sync(request([first, pending]))).updated, true);
  assert.equal(live.phase.kind, 'maintenance');
  assert.equal((await sync(request([first, pending]))).updated, false);
  assert.equal(reservations, 1);
  assert.equal(events.filter((event: any) => event.type === 'turn/end').length, 1);
  assert.equal((await sync(request([first, { ...turn('second', 'Working. Complete.'), id: 'two', complete: true }]))).updated, true);
  await running;
  assert.equal(live.phase.kind, 'idle');
  assert.equal(live.phase.lastTurn, 2);
  assert.equal(events.at(-1)?.data.reason.kind, 'completed');
  const third = { ...turn('third', 'Waiting.'), id: 'three', complete: false };
  await sync(request([first, { ...turn('second', 'Working. Complete.'), id: 'two', complete: true }, third]));
  assert.equal(reservations, 2);
  inserted!();
  await running;
  assert.equal(live.phase.kind, 'idle');
  assert.equal(live.phase.lastTurn, 3);
  assert.equal(events.at(-1)?.data.reason.kind, 'interrupted');
  assert.equal(events.at(-1)?.data.turn, 3);
});

test('a TUI rewind or an older native store does not overwrite or replay a newer DSH branch', () => {
  const events = initial([turn('first', 'one'), turn('DSH-only input', 'two')]);
  assert.deepEqual(nativeUpdates({ events, history: history([turn('first', 'one')]), route: 'claude', sessionId: 'dsh-1' }), []);
  assert.deepEqual(nativeUpdates({ events, history: history([turn('first', 'different'), turn('another branch', 'three')]), route: 'claude', sessionId: 'dsh-1' }), []);
});

// 2026-11-27: a session that DSH's own loop had been running lost the last answer of a turn (it was cut before DSH wrote it) and the synchronization, which should have
// brought it back from the harness's store, did nothing for the session: DSH's newest user message had no counterpart in the store. Three things made it so, and each is here.
const dshTurn = (events: any[], number: number, steps: any[]) => {
  const push = (type: string, data: any, extra: any = {}) => events.push({ seq: events.at(-1).seq + 1, time: 5000 + events.length, type, data, ...extra });
  const typed = (id: string, content: any[]) => push('user/message', { id, role: 'user', source: { kind: 'user' }, content }, { surfaceOp: 'append' });
  push('turn/start', { turn: number });
  steps.forEach((step, index) => {
    push('step/start', { turn: number, step: index + 1 });
    for (const input of step.inputs ?? []) typed(input.id, input.content);
    if (step.context) push('user/message', { id: `ctx-${number}-${index}`, role: 'user', source: { kind: step.context }, content: [{ type: 'text', text: 'Time sampled while preparing the step.' }] }, { surfaceOp: 'append' });
    if (step.blocks) push('assistant/message', { turn: number, step: index + 1, message: { role: 'assistant', content: step.blocks, source: { kind: 'model', provider: 'claude', model: 'test', replayState: { harness: 'claude', nativeSessionId: 'native-1' } } } }, { surfaceOp: 'append' });
    push('step/end', { turn: number, step: index + 1 });
  });
};
const words = (events: any[]) => events.filter((event: any) => event.type === 'assistant/message').flatMap((event: any) => event.data.message.content.filter((block: any) => block.type === 'text').map((block: any) => block.text));

test('a message with pictures, DSH\'s own time note and a message typed while the harness worked do not blind the synchronization to an answer that DSH lost', () => {
  const earlier = turn('earlier question', 'earlier answer');
  const events = initial([earlier]);
  // The turn as DSH's loop wrote it: the picture before the words (as DSH's composer writes it), its own time note, a message typed in the middle, and no record of the last answer.
  dshTurn(events, 2, [
    { inputs: [{ id: 'u2', content: [{ type: 'image', attachment: 'pic-1' }, { type: 'text', text: 'look at this' }] }], context: 'time-context',
      blocks: [{ type: 'text', text: 'Looking.' }, { type: 'tool-call', id: 'read-1', name: 'Read', arguments: '{}' }] },
    { inputs: [{ id: 'u3', content: [{ type: 'text', text: 'and the other one too' }] }], blocks: [{ type: 'tool-call', id: 'read-2', name: 'Read', arguments: '{}' }] },
    {},
  ]);
  events.push({ seq: events.at(-1).seq + 1, time: 9000, type: 'turn/end', data: { turn: 2, reason: { kind: 'error', error: { message: 'The turn was interrupted.', code: 'ABORTED' } } } });
  // The harness's store: the picture after the words, the message typed meanwhile as the input of the step that took it up (one step later than where DSH put it), and the answer DSH never recorded.
  const lost = { ...turn('look at this', ''), id: 'two', parts: [{ type: 'text', text: 'look at this' }, { type: 'image', skipped: true }], complete: true,
    steps: [
      { blocks: [{ type: 'text', text: 'Looking.' }, { type: 'tool-call', id: 'read-1', name: 'Read', arguments: '{}' }], calls: [{ id: 'read-1' }] },
      { blocks: [{ type: 'tool-call', id: 'read-2', name: 'Read', arguments: '{}' }], calls: [{ id: 'read-2' }] },
      { input: { id: 'q1', prompt: 'and the other one too' }, blocks: [{ type: 'text', text: 'Both look fine.' }], calls: [] },
    ], results: new Map([['read-1', { output: 'file' }], ['read-2', { output: 'file' }]]) };
  const update = history([earlier, lost]);
  const added = nativeUpdates({ events, history: update, route: 'claude', sessionId: 'dsh-1' });
  assert.deepEqual(words(added), ['Both look fine.'], 'the answer DSH lost is the only thing added');
  assert.equal(added.some((event: any) => event.type === 'user/message'), false, 'nothing the person said is said twice');
  assert.deepEqual(nativeUpdates({ events: [...events, ...added], history: update, route: 'claude', sessionId: 'dsh-1' }), [], 'and once added there is nothing more');
});

test('a message DSH has that the harness never saw still keeps the synchronization from appending anything', () => {
  const earlier = turn('earlier question', 'earlier answer');
  const events = initial([earlier]);
  dshTurn(events, 2, [{ inputs: [{ id: 'u2', content: [{ type: 'text', text: 'typed in DSH, never delivered' }] }], context: 'time-context' }]);
  assert.deepEqual(nativeUpdates({ events, history: history([earlier, turn('something else', 'native-only answer')]), route: 'claude', sessionId: 'dsh-1' }), []);
});

test('an old text-only branch cannot answer the same words sent with a picture', () => {
  const earlier = turn('earlier question', 'earlier answer');
  const events = initial([earlier]);
  dshTurn(events, 2, [{ inputs: [{ id: 'u2', content: [
    { type: 'image', attachment: 'pic-1' }, { type: 'text', text: 'look at this' },
  ] }] }]);
  const sync = (next: ReturnType<typeof turn>) => nativeUpdates({ events, history: history([earlier, next]), route: 'claude', sessionId: 'dsh-1' });
  assert.deepEqual(sync(turn('look at this', 'Reply from the older branch.')), []);
  assert.deepEqual(words(sync(turn('look at this\n[image]', 'Reply to the picture.'))), ['Reply to the picture.']);
});

test('a message typed while the harness worked, which an older reading of the store did not know, does not stop what comes after it', () => {
  const base = { ...turn('go', 'Started.'), id: 'one' };
  // DSH imported the turn without the message typed in the middle: it has the answer of that step but not the message.
  const events = initial([{ ...base, steps: [base.steps[0], { blocks: [{ type: 'text', text: 'Done.' }], calls: [] }] }]);
  const update = history([{ ...base, steps: [
    base.steps[0],
    { input: { id: 'q', prompt: 'and this too' }, blocks: [{ type: 'text', text: 'Done.' }], calls: [] },
    { blocks: [{ type: 'text', text: 'Extra.' }], calls: [] },
  ] }]);
  const added = nativeUpdates({ events, history: update, route: 'claude', sessionId: 'dsh-1' });
  assert.deepEqual(words(added), ['Extra.']);
});

for (const api of ['legacy', 'query']) test(`live synchronization publishes through Session.append during idle maintenance and never takes a second writer (${api})`, async () => {
  const events = initial([turn('question', 'answer')]);
  let maintenance = 0;
  let flushed = false;
  const published: any[][] = [];
  const live = {
    status: 'idle',
    phase: { kind: 'idle', lastTurn: 1 },
    session: {
      get seq() { return events.length; },
      append(type: string, data: any, options: any) { events.push({ seq: events.length, time: 2000 + events.length, type, data, ...options }); },
    },
    runMaintenance: async (job: () => unknown) => {
      maintenance++;
      const reservation = { ...live.phase, kind: 'maintenance' };
      live.phase = reservation;
      try { return await job(); }
      finally { live.phase = { kind: 'idle', lastTurn: reservation.lastTurn }; }
    },
  };
  const sync = createNativeSync({
    persistence: () => ({ open: () => { throw new Error('writer must not be opened'); }, flush: async () => { flushed = true; } }),
    onHistoryAppended: (id: string, updates: any[]) => {
      assert.equal(id, 'dsh-1');
      assert.equal(flushed, true, 'attention follows the durable append');
      published.push(updates);
    },
    agents: () => ({ get: () => live }),
    ...(api === 'query'
      ? { query: () => ({ readSession: async () => ({ session: { id: 'dsh-1', cwd: '/work' }, events: [...events] }) }) }
      : { controller: () => ({ inspect: async () => ({ events: [...events] }) }) }),
  });
  const request = { sessionId: 'dsh-1', route: 'claude', history: history([turn('question', 'answer'), turn('next', 'new answer')]) };
  live.status = 'running';
  assert.equal((await sync(request)).deferred, true);
  assert.equal(maintenance, 0);
  assert.equal(published.length, 0);
  live.status = 'idle';
  assert.equal((await sync(request)).updated, true);
  assert.equal(maintenance, 1);
  assert.equal(live.phase.lastTurn, 2, 'the next real prompt must start turn 3, not reuse imported turn 2');
  assert.equal(published.length, 1);
  assert.ok(JSON.stringify(published[0]).includes('new answer'));
  assert.equal((await sync(request)).updated, false);
  assert.equal(published.length, 1);
});

test('live synchronization defers for an unknown driver instead of appending turns it cannot safely resume', async () => {
  const events = initial([turn('question', 'answer')]);
  const live = {
    status: 'idle',
    session: { seq: events.length, append() { throw new Error('unsafe append'); } },
    runMaintenance: async (job: () => unknown) => job(),
  };
  const sync = createNativeSync({
    persistence: () => ({ open() { throw new Error('a live writer already exists'); } }),
    agents: () => ({ get: () => live }),
    controller: () => ({ inspect: async () => ({ events: [...events] }) }),
  });
  assert.equal((await sync({
    sessionId: 'dsh-1', route: 'claude', history: history([turn('question', 'answer'), turn('next', 'new answer')]),
  })).deferred, true);
});

test('Properties exposes the native id and its exact resume command, including shell-safe quoting', async () => {
  const links = { nativeKey: () => 'claude:abc-123' };
  assert.deepEqual(await sessionInfo({ key: 'dsh:session-1', links }), { provider: 'claude', sessionId: 'abc-123', command: 'claude --resume abc-123' });
  assert.equal((await sessionInfo({ key: "codex:bad'; echo nope", links })).command, "codex resume 'bad'\\''; echo nope'");
  assert.equal((await sessionInfo({ key: 'dsh:session-2', query: { readSession: async () => ({ events: [] }) } })).command, null);
});

test('Properties recovers a native resume command through sessionQuery when the link is missing', async () => {
  const query = { readSession: async (id: string) => {
    assert.equal(id, 'dsh-1');
    return { session: { id }, events: initial([turn('question', 'answer')], 'codex') };
  } };
  assert.deepEqual(await sessionInfo({ key: 'dsh:dsh-1', query }), {
    provider: 'codex', sessionId: 'native-1', command: 'codex resume native-1',
  });
});

test('Properties propagates history read failure instead of pretending the native identity is pending', async () => {
  const failure = new Error('Session not found');
  await assert.rejects(sessionInfo({ key: 'dsh:missing', query: { readSession: async () => { throw failure; } } }), (error) => error === failure);
  await assert.rejects(sessionInfo({ key: 'dsh:unsupported' }), { code: 'UNSUPPORTED' });
});

test('live synchronization scans Session.eventAt without calling observeSession or cloning tool results', async () => {
  const base = initial([turn('question', 'answer')]);
  const events = [
    ...base,
    { seq: base.length, type: 'tool/result', time: 9999, surfaceOp: 'append', data: { message: { content: [{ type: 'text', text: 'huge' }] } } },
  ];
  const appended: any[] = [];
  const live = {
    status: 'idle',
    phase: { kind: 'idle', lastTurn: 1 },
    session: {
      header: { id: 'dsh-live' },
      get seq() { return events.length; },
      eventAt: (index: number) => events[index],
      append: (type: string, data: any, opts?: any) => {
        const next = { seq: events.length, type, data, time: 10_000, ...(opts ?? {}) };
        events.push(next);
        appended.push(next);
      },
    },
    runMaintenance: async (job: (signal: AbortSignal) => unknown) => {
      const reservation = { ...live.phase, kind: 'maintenance' };
      live.phase = reservation;
      try { return await job(new AbortController().signal); }
      finally { live.phase = { kind: 'idle', lastTurn: reservation.lastTurn }; }
    },
  };
  const sync = createNativeSync({
    persistence: () => ({ flush: async () => {} }),
    agents: () => ({ get: () => live }),
    query: () => ({
      observeSession() { assert.fail('live sync with eventAt must not call observeSession'); },
      readSession() { assert.fail('live sync with eventAt must not call readSession'); },
    }),
  });
  const result = await sync({
    sessionId: 'dsh-live', route: 'claude',
    history: history([turn('question', 'answer'), turn('next', 'new answer')]),
  });
  assert.equal(result.updated, true);
  assert.equal(appended[0]?.seq, base.length + 1);
  assert.ok(appended.some((event) => event.type === 'assistant/message'));
});
