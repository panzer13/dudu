import { test } from 'node:test';
import assert from 'node:assert/strict';
import { AsyncQueue } from '../host/providers/async.mjs';
import { contextUsageTracker } from '../host/providers/context-usage.mjs';
import { createSessionTools } from '../host/providers/cron-tools.mjs';
import { HarnessBridge } from '../host/providers/harness-bridge.mjs';
import { planProviderSwitch } from '../host/providers/handoff/history.mjs';
import { createNativeHandoffs, findLatestOwner } from '../host/providers/handoff/native-handoff.mjs';
import { nativeUpdates } from '../host/providers/native/sync.mjs';
import { contextHandoffs, createContextHandoffStore } from '../host/providers/handoff/store.mjs';
import { readThreadPage } from '../host/providers/handoff/thread-read.mjs';

// T3 Code's provider switch on a DSH session: the turns the target agent has not seen go with its next prompt, all of them the first
// time it joins, only the ones it missed when it comes back; nothing when the latest turn was its own.

let seq = 0;
const at = () => ++seq;
const selection = (provider, model) => ({ seq: at(), type: 'model/selection', data: { provider, model } });
function turn(n: number, provider: string, said: string, answered: string, nativeSessionId?: string) {
  return [
    { seq: at(), type: 'turn/start', data: { turn: n } },
    { seq: at(), type: 'user/message', surfaceOp: 'append', data: { role: 'user', id: `m${n}`, source: { kind: 'user', rpcId: `rpc-${n}` }, content: [{ type: 'text', text: said }] } },
    { seq: at(), type: 'assistant/message', surfaceOp: 'append', data: { turn: n, message: {
      role: 'assistant', content: [{ type: 'text', text: answered }],
      source: { kind: 'model', provider, model: 'm', ...(nativeSessionId ? { replayState: { harness: provider, nativeSessionId } } : {}) },
    } } },
    { seq: at(), type: 'turn/end', data: { turn: n, reason: { kind: 'completed' } } },
  ];
}
const begun = (n: number, said: string) => [
  { seq: at(), type: 'turn/start', data: { turn: n } },
  { seq: at(), type: 'user/message', surfaceOp: 'append', data: { role: 'user', id: `m${n}`, source: { kind: 'user', rpcId: `rpc-${n}` }, content: [{ type: 'text', text: said }] } },
];

test('the plan: full the first time an agent joins, the delta when it comes back, nothing after its own turn', () => {
  const events = [selection('claude', 'm'), ...turn(1, 'claude', '测试一点消息', '收到', 'claude-native'), selection('codex', 'm'), ...turn(2, 'codex', '画一个鹈鹕', '已画好', 'codex-native')];
  const toCodex = planProviderSwitch({ events: events.slice(0, 6), threadId: 'dsh:s', route: 'codex', linked: false });
  assert.equal(toCodex?.strategy, 'full_thread_summary');
  assert.deepEqual(toCodex?.coveredRunOrdinals, { from: 1, to: 1 });
  assert.deepEqual(toCodex?.items.map((item: any) => [item.type, item.text]), [['user_message', '测试一点消息'], ['assistant_message', '收到']]);

  const backToClaude = planProviderSwitch({ events, threadId: 'dsh:s', route: 'claude', linked: true });
  assert.equal(backToClaude?.strategy, 'delta_since_target_last_seen');
  assert.deepEqual(backToClaude?.coveredRunOrdinals, { from: 2, to: 2 }, 'Claude already has turn 1 in its own session');
  assert.equal(backToClaude?.from.route, 'codex');

  assert.equal(planProviderSwitch({ events, threadId: 'dsh:s', route: 'codex', linked: true }), null, 'the latest turn was its own');
});

function fakeDriver({ injects }: { injects: boolean }) {
  const started: any[] = [];
  return {
    id: injects ? 'codex' : 'claude', route: injects ? 'codex' : 'claude', name: 'Fake', started, injectsHistory: injects,
    async start(options: any) {
      const events = new AsyncQueue();
      started.push(options);
      return {
        nativeSessionId: `native-${started.length}`, historyDelivery: options.history ? 'injected' : undefined,
        events: { async *[Symbol.asyncIterator]() { for (;;) { const next = await events.next(); if (next.done) return; yield next.value; } } },
        pushUserMessage() {}, async interrupt() {}, async close() { events.close(); },
      };
    },
  };
}
const bridgeOf = (driver: any) => new HarnessBridge({ driver, agentOf: () => ({ session: { header: { cwd: '/work' } } }), permissionOf: () => 'workspace-write' });
const prompt = (n: number, text: string) => ({ id: `m${n}`, role: 'user', source: { kind: 'user', rpcId: `rpc-${n}` }, content: [{ type: 'text', text }] });

test('Codex takes the history as its own items before the prompt; the turn carries it once and the desktop row is recorded', async () => {
  const events = [selection('claude', 'm'), ...turn(1, 'claude', '测试一点消息', '收到', 'claude-native'), selection('codex', 'm'), ...begun(2, '我刚刚说了什么')];
  const driver = fakeDriver({ injects: true });
  const bridge = bridgeOf(driver);
  await bridge.begin('s-inject', { prompts: [prompt(2, '我刚刚说了什么')], events, model: 'm' });
  const first = driver.started[0];
  assert.equal(first.prompt, '我刚刚说了什么', 'the prompt is the owner\'s message alone');
  // As in the owner's T3 thread (Codex rollout line 7): the coverage first, then one item per historical message.
  assert.match(first.history.items[0].content[0].text, /^Context handoff \(full_thread_summary\):\nProvider context handoff\. Thread: dsh:s-inject\. Covered app runs: 1-1\./);
  assert.deepEqual(first.history.items.slice(1).map((item: any) => item.content[0].text.split('\n').at(-1)), ['测试一点消息', '收到']);

  const row = contextHandoffs.list().find((record: any) => record.sessionId === 's-inject');
  assert.deepEqual([row?.rpcIds, row?.status, row?.from?.route, row?.to?.route], [['rpc-2'], 'injected', 'claude', 'codex']);

  // The same turn going on (pending prompts after the first answer) does not hand anything over again.
  await bridge.begin('s-inject', { prompts: [prompt(2, '我刚刚说了什么')], link: { nativeSessionId: 'native-1' }, events, model: 'm' });
  assert.equal(driver.started[1].history, undefined);
});

test('another agent gets the history ahead of its prompt, as T3 sends it to Claude', async () => {
  const events = [selection('codex', 'm'), ...turn(1, 'codex', '画一个鹈鹕', '已画好', 'codex-native'), selection('claude', 'm'), ...begun(2, '你好')];
  const driver = fakeDriver({ injects: false });
  await bridgeOf(driver).begin('s-inline', { prompts: [prompt(2, '你好')], events, model: 'm' });
  const sent = driver.started[0].prompt;
  assert.match(sent, /^Context handoff \(full_thread_summary\):\nProvider context handoff\. Thread: dsh:s-inline\./);
  assert.match(sent, /\[Historical user; user_message; [^\]]*\]\n画一个鹈鹕/);
  assert.ok(sent.endsWith('User message:\n你好'));
  assert.equal(contextHandoffs.list().find((record: any) => record.sessionId === 's-inline')?.status, 'inline');
});

test('what a returning agent missed no longer fits its native session: it gets a fresh one with the whole conversation (T3 recovery)', async () => {
  contextUsageTracker.recordCapacity('claude', 'm', 200_000);
  contextUsageTracker.recordUsage('s-fresh', 'claude', 'm', 199_000);
  const events = [selection('claude', 'm'), ...turn(1, 'claude', '测试一点消息', '收到', 'claude-native'), selection('codex', 'm'), ...turn(2, 'codex', '画一个鹈鹕', '已画好', 'codex-native'), selection('claude', 'm'), ...begun(3, '你好')];
  const driver = fakeDriver({ injects: false });
  await bridgeOf(driver).begin('s-fresh', { prompts: [prompt(3, '你好')], link: { nativeSessionId: 'claude-native' }, events, model: 'm' });
  const started = driver.started[0];
  assert.equal(started.resume, undefined, 'the full native session is left behind');
  assert.match(started.prompt, /^Context handoff \(full_thread_summary\):\nProvider context handoff\. Thread: dsh:s-fresh\. Covered app runs: 1-2\./);
  assert.match(started.prompt, /\[Historical user; user_message; [^\]]*\]\n测试一点消息/, 'its own first turn goes too: the new session has none of it');
  assert.match(started.prompt, /\[Historical user; user_message; [^\]]*\]\n画一个鹈鹕/);
  assert.equal(driver.started.length, 1);
  assert.deepEqual(contextHandoffs.list().filter((record: any) => record.sessionId === 's-fresh').map((record: any) => [record.rpcIds, record.status, record.from?.route, record.to?.route]), [[['rpc-3'], 'inline', 'codex', 'claude']]);

  // Without a measured native session the same turn is the plain delta, and nothing is abandoned.
  const roomy = fakeDriver({ injects: false });
  await bridgeOf(roomy).begin('s-roomy', { prompts: [prompt(3, '你好')], link: { nativeSessionId: 'claude-native' }, events, model: 'm' });
  assert.equal(roomy.started[0].resume, 'claude-native');
  assert.match(roomy.started[0].prompt, /Context handoff \(delta_since_target_last_seen\)/);
});

test('a switch to DSH\'s own loop is recorded like any other handoff (nothing to deliver), on the message that carried it', async () => {
  const claudeThenDsh = [selection('claude', 'm'), ...turn(1, 'claude', '测试一点消息', '收到', 'claude-native')];
  const dsh = { provider: 'deepseek-official', model: 'deepseek-flash' };
  const turnOn = async (events: any[], over: any, ...rpcIds: string[]) => {
    const store = createContextHandoffStore();
    const watcher = createNativeHandoffs({ store, eventsOf: async () => events, selectionOf: () => dsh, isIssueSession: () => true, ...over });
    watcher.observe({ id: 's' }, { type: 'turn/start', data: { turn: 2 } });
    await Promise.all(rpcIds.map((rpcId) => watcher.observe({ id: 's' }, { type: 'user/message', data: { role: 'user', source: { kind: 'user', rpcId }, content: [] } })));
    return store.list();
  };
  // Claude's turn 1 is done, the next turn runs on DeepSeek; a turn that takes two messages names both.
  const [row, ...rest] = await turnOn(claudeThenDsh, {}, 'rpc-2', 'rpc-3');
  assert.deepEqual(rest, []);
  assert.deepEqual([row.rpcIds, row.status, row.strategy, row.coveredRunOrdinals, row.from.route, row.to], [['rpc-2', 'rpc-3'], 'native', 'native_replay', { from: 1, to: 1 }, 'claude', { route: 'deepseek', ...dsh }]);
  // No handoff: the same agent as the last turn, a harness (the bridge records its own), or a conversation that is no issue's.
  const sameAgent = [selection('deepseek-official', 'deepseek-flash'), ...turn(1, 'deepseek-official', 'a', 'b')];
  assert.deepEqual(await turnOn(sameAgent, {}, 'rpc-2'), []);
  assert.deepEqual(await turnOn(claudeThenDsh, { selectionOf: () => ({ provider: 'claude', model: 'm' }) }, 'rpc-2'), []);
  assert.deepEqual(await turnOn(claudeThenDsh, { isIssueSession: () => false }, 'rpc-2'), []);
});

test('a handoff stays pending until delivery completes (surviving mid-turn sync turns and pre-delivery failures)', async () => {
  const events = [selection('claude', 'haiku'), ...turn(1, 'claude', '测试一点消息', '收到', 'claude-native')];
  let chosen: any = { provider: 'codex', model: 'gpt' };
  const store = createContextHandoffStore();
  const watcher = createNativeHandoffs({ store, eventsOf: async () => (events.length ? events : undefined), selectionOf: () => chosen, isIssueSession: (id: string) => id !== 'plain' });
  // Nothing seen live: the stored conversation says Claude ran the last delivered turn, and Codex is chosen.
  const pending = await watcher.pendingOf('s');
  assert.deepEqual([pending?.from.route, pending?.from.provider, pending?.to.route, pending?.to.provider], ['claude', 'claude', 'codex', 'codex']);
  assert.equal(await watcher.pendingOf('plain'), null, 'only an issue\'s conversation changes agents');
  // A continuation turn started by native sync (DUD-25) does not clear pending when turn/start fires with the new selection.
  watcher.observe({ id: 's' }, { type: 'turn/start', data: { turn: 2 } });
  assert.equal((await watcher.pendingOf('s'))?.to.route, 'codex');
  watcher.observe({ id: 's' }, { type: 'assistant/message', data: { turn: 2, message: { role: 'assistant', content: [], source: { kind: 'model', provider: 'claude', model: 'haiku' } } } });
  watcher.observe({ id: 's' }, { type: 'turn/end', data: { turn: 2, reason: { kind: 'completed' } } });
  assert.deepEqual([(await watcher.pendingOf('s'))?.from.route, (await watcher.pendingOf('s'))?.to.route], ['claude', 'codex']);
  // Turn 3 starts and has only a staged (undelivered) handoff: pending remains visible until marked delivered.
  watcher.observe({ id: 's' }, { type: 'turn/start', data: { turn: 3 } });
  const base = { id: 's:codex:3', sessionId: 's', threadId: 'dsh:s', rpcIds: ['rpc-3'], from: { route: 'claude', provider: 'claude', model: 'haiku' }, to: { route: 'codex', provider: 'codex', model: 'gpt' } };
  store.save({ ...base, delivery: { status: 'pending', runId: 'turn-3' } });
  assert.equal((await watcher.pendingOf('s'))?.to.route, 'codex');
  store.save({ ...base, delivery: { status: 'injected', runId: 'turn-3' } });
  assert.equal(await watcher.pendingOf('s'), null);
  // Choosing Claude again right after delivery is immediately a new switch from Codex.
  chosen = { provider: 'claude', model: 'haiku' };
  assert.deepEqual([(await watcher.pendingOf('s'))?.from.route, (await watcher.pendingOf('s'))?.to.route], ['codex', 'claude']);
  // Mid-turn switch Codex -> DeepSeek where Codex finishes the active turn still records DeepSeek's handoff on the next turn.
  const dshStore = createContextHandoffStore();
  let dshChosen: any = { provider: 'codex', model: 'gpt' };
  const codexEvents = [selection('codex', 'gpt'), ...turn(1, 'codex', 'step', 'done', 'codex-native')];
  const dshWatcher = createNativeHandoffs({ store: dshStore, eventsOf: async () => codexEvents, selectionOf: () => dshChosen, isIssueSession: () => true });
  dshWatcher.observe({ id: 'mid' }, { type: 'turn/start', data: { turn: 1 } });
  dshWatcher.observe({ id: 'mid' }, { type: 'assistant/message', data: { turn: 1, message: { role: 'assistant', content: [], source: { kind: 'model', provider: 'codex', model: 'gpt' } } } });
  dshChosen = { provider: 'deepseek-official', model: 'deepseek-flash' };
  dshWatcher.observe({ id: 'mid' }, { type: 'turn/end', data: { turn: 1, reason: { kind: 'completed' } } });
  assert.deepEqual([(await dshWatcher.pendingOf('mid'))?.from.route, (await dshWatcher.pendingOf('mid'))?.to.route], ['codex', 'deepseek']);
  dshWatcher.observe({ id: 'mid' }, { type: 'turn/start', data: { turn: 2 } });
  await dshWatcher.observe({ id: 'mid' }, { type: 'user/message', data: { role: 'user', source: { kind: 'user', rpcId: 'rpc-next' }, content: [] } });
  assert.equal(dshStore.list().length, 1);
  assert.equal(await dshWatcher.pendingOf('mid'), null);
  // A failed turn that never reached the new provider neither hides pending nor drops the handoff plan on retry.
  const withFailed = [
    ...events, selection('codex', 'gpt'),
    ...begun(2, 'retry me'), { seq: at(), type: 'turn/end', data: { turn: 2, reason: { kind: 'error', error: { message: 'boom' } } } },
  ];
  const retryPlan = planProviderSwitch({ events: withFailed, threadId: 'dsh:s', route: 'codex', linked: false });
  assert.deepEqual([retryPlan?.from.route, retryPlan?.coveredRunOrdinals], ['claude', { from: 1, to: 2 }]);
  assert.equal((await createNativeHandoffs({ store: createContextHandoffStore(), eventsOf: async () => withFailed, selectionOf: () => ({ provider: 'codex', model: 'gpt' }), isIssueSession: () => true }).pendingOf('s'))?.from.route, 'claude');
  // The same agent as the latest delivered turn, and a conversation without one, have nothing to hand over.
  const fresh = createNativeHandoffs({ store: createContextHandoffStore(), eventsOf: async () => events.slice(0, 1), selectionOf: () => chosen, isIssueSession: () => true });
  assert.equal(await fresh.pendingOf('empty'), null);
  assert.equal(await createNativeHandoffs({ store: createContextHandoffStore(), eventsOf: async () => events, selectionOf: () => chosen, isIssueSession: () => true }).pendingOf('same'), null);
});

test('native sync stamps continuation replies with the synced route\'s model after a mid-turn switch to another provider', () => {
  const base = [
    selection('claude', 'sonnet'),
    { seq: 2, type: 'turn/start', data: { turn: 1 } },
    { seq: 3, type: 'user/message', surfaceOp: 'append', data: { role: 'user', id: 'm1', source: { kind: 'user' }, content: [{ type: 'text', text: 'go' }] } },
    selection('antigravity', 'gemini-4-neon'),
    { seq: 5, type: 'turn/end', data: { turn: 1, reason: { kind: 'error' } } },
  ];
  const added = nativeUpdates({
    events: base, route: 'claude', sessionId: 's',
    history: { id: 'c1', cwd: '/work', createdAt: 1, turns: [{ id: 't1', prompt: 'go', steps: [{ blocks: [{ type: 'text', text: 'done' }] }], results: new Map(), complete: true }] },
  });
  const reply = added.find((event: any) => event.type === 'assistant/message');
  assert.equal(reply?.data?.message?.source?.model, 'sonnet');
});

test('thread_read is served read-only: Codex refuses a tool that needs an approval nobody can give', async () => {
  const events = [selection('claude', 'm'), ...turn(1, 'claude', '暗号是「雨燕戊」', 'ok', 'n')];
  const served: any[] = [];
  const tools = createSessionTools({
    routes: ['codex'], history: async () => events,
    serve: async (options: any) => { served.push(options); return { server: { name: 'dudu', type: 'http', url: 'http://127.0.0.1:1/mcp' }, close: async () => {} }; },
  });
  try {
    await tools.forSession('s-tool', 'codex', { agent: { id: 'a', session: { id: 'a' } }, signal: new AbortController().signal });
    const tool = served[0].tools.find((candidate: any) => candidate.name === 'thread_read');
    assert.equal(tool.annotations.readOnlyHint, true);
    const read = await tool.handler({ view: 'activity' }, { signal: new AbortController().signal });
    assert.match(read.content[0].text, /雨燕戊/);
  } finally { await tools.close(); }
});

test('thread_read reads back an item the handoff names, in pieces', () => {
  const long = 'x'.repeat(50);
  const events = [selection('claude', 'm'), ...turn(1, 'claude', long, 'ok', 'n')];
  const id = `e${events[2].seq}`;
  const first = readThreadPage(events, 'dsh:s', { itemId: id, maxCharsPerItem: 20 });
  assert.deepEqual([first.items[0].text.length, first.items[0].nextTextOffset], [20, 20]);
  const last = readThreadPage(events, 'dsh:s', { itemId: id, textOffset: 40, maxCharsPerItem: 20 });
  assert.deepEqual([last.items[0].text, last.items[0].nextTextOffset], ['x'.repeat(10), null]);
});

test('findLatestOwner resolves the newest delivered turn from live eventAt without touching older pages or eventsOf', async () => {
  const events = [
    selection('claude', 'sonnet'),
    ...turn(1, 'claude', 'old', 'old answer', 'c1'),
    ...Array.from({ length: 300 }, (_, i) => ({ seq: 100 + i, type: 'tool/result', time: 100 + i, data: {} })),
    selection('codex', 'gpt-5'),
    ...turn(2, 'codex', 'recent', 'recent answer', 'x1'),
  ].map((event, seq) => ({ ...event, seq }));
  let touched = 0;
  const session = {
    header: { id: 's-live' },
    seq: events.length,
    eventAt: (index: number) => { touched++; return events[index]; },
  };
  const watcher = createNativeHandoffs({
    store: createContextHandoffStore(),
    latestOwner: (id: string) => findLatestOwner({ id, live: () => session }),
    eventsOf: async () => { assert.fail('latestOwner scan must avoid full eventsOf reads'); },
    selectionOf: () => ({ provider: 'claude', model: 'sonnet' }),
    isIssueSession: () => true,
  });
  const pending = await watcher.pendingOf('s-live');
  assert.equal(pending?.from.route, 'codex');
  assert.equal(pending?.to.route, 'claude');
  assert.ok(touched <= 128, `expected tail scan only, touched ${touched} events`);
});
