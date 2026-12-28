import assert from 'node:assert/strict';
import { applyListDelta } from '../host/native-list-delta.mjs';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { pathToFileURL } from 'node:url';
import { contentDigest } from '../host/assistant/sessions/session-state.mjs';
import { createNativeQuestions } from '../host/native-questions.mjs';
import { createContextHandoffStore } from '../host/providers/handoff/store.mjs';
import {
  NATIVE_METHODS,
  createNativeBridge,
  createTypertRpcAdapter,
} from '../host/native-bridge.mjs';

function iterable(frames, delayBeforeDoneMs = 0, keepOpen = false) {
  let disposed = false;
  let finish;
  return {
    [Symbol.asyncIterator]() {
      let index = 0;
      return {
        async next() {
          if (disposed) return { done: true };
          if (index < frames.length) return { value: frames[index++], done: false };
          if (delayBeforeDoneMs) {
            await new Promise((resolve) => setTimeout(resolve, delayBeforeDoneMs));
          }
          if (keepOpen && !disposed) return new Promise((resolve) => { finish = resolve; });
          return { done: true };
        },
        async return() {
          return { done: true };
        },
      };
    },
    async dispose() { disposed = true; finish?.({ done: true }); },
  };
}

function eventMessage(id, seq, value) {
  return {
    type: 'event',
    event: {
      type: 'assistant/message',
      seq,
      time: seq,
      surfaceOp: 'append',
      data: { message: { id, content: [{ type: 'text', text: value }] } },
    },
  };
}

function makeHarness({
  snapshot,
  followFrames = [],
  controlFrames = [],
  followDelayMs = 0,
  rows,
  projections,
  scheduleTasks = [],
  responses = {},
  workspaces = { items: [] },
  conversationReads,
  questionBridge,
  codexSpeed,
  sessionActivity,
  acknowledgeRead,
  sessionSearch,
  assistantConversation,
  assistant,
  fileTransfers,
  foreground,
  handoffs,
  pendingHandoff,
  submission,
  streams = {},
} = {}) {
  const calls = [];
  const sessionRows = rows ?? [{
    sessionId: 'session-1',
    title: 'Current session',
    status: 'running',
    updatedAt: 123,
  }];
  const rpc = {
    async call(channel, endpoint, ...args) {
      calls.push({ channel, endpoint, args });
      if (responses[endpoint] !== undefined) {
        const reply = responses[endpoint];
        return typeof reply === 'function' ? reply(...args) : reply;
      }
      if (endpoint === 'session/list') return { items: sessionRows };
      if (endpoint === 'session/projections') return { values: projections ?? {} };
      if (endpoint === 'userQuestions/answer') return true;
      if (endpoint === 'pluginManager/listPlugins') {
        return [{
          entryId: 'entry-1',
          moduleName: '@example/dsh-plugin',
          enabled: true,
          meta: { name: 'Example', description: 'Plugin detail' },
        }];
      }
      if (endpoint === 'schedule/catalog') return scheduleTasks;
      if (endpoint === 'workspace/follow') {
        throw new Error('workspace/follow must be opened as a stream');
      }
      return {};
    },
    async open(_channel, endpoint, ...args) {
      if (streams[endpoint]) return streams[endpoint](...args);
      if (endpoint === 'workspace/follow') {
        return iterable([{ type: 'baseline', value: workspaces }]);
      }
      if (endpoint === 'session/follow') {
        return iterable([snapshot, ...followFrames], followDelayMs, true);
      }
      if (endpoint === 'session/control') return iterable(controlFrames, followDelayMs, true);
      throw new Error(`unexpected stream endpoint: ${endpoint}`);
    },
  };
  return { bridge: createNativeBridge({ rpc, conversationReads, fileTransfers, questionBridge, codexSpeed, sessionActivity, acknowledgeRead, sessionSearch, assistantConversation, assistant, foreground, handoffs, pendingHandoff,
    // DSH's agent of a session works when its row in DSH's list says so (what a conversation is drawn as before the bridge holds the list).
    submission: submission ?? { running: (id) => sessionRows.some((row) => (row.sessionId ?? row.id) === id && (row.running || row.status === 'running')), modeOf: () => 'queue' } }), calls };
}

test('phone Codex speed follows the current model and changes only its service tier', async () => {
  const values = { modelSelection: { next: { provider: 'codex', model: 'a:b', reasoningEffort: 'xhigh' } },
    duduCodexSpeed: { model: 'a:b', tier: 'priority' } };
  const writes = [];
  const { bridge, calls } = makeHarness({
    snapshot: { type: 'snapshot', cursor: 0, records: [], projections: { values } },
    codexSpeed: { tiers: () => ['priority', 'unknown'], set: args => { writes.push(args); return { outcome: 'success', tier: args.tier }; } },
  });
  const params = { id: 'session-1' };
  const capable = { client: { capabilities: ['conversation.codex-speed'] } };
  assert.equal((await bridge.dispatch('session.open', params, {})).codexSpeed, undefined);
  const detail = await bridge.dispatch('session.open', params, capable);
  assert.deepEqual(detail.codexSpeed, { modelId: 'codex:a:b', tier: 'priority', tiers: ['priority'] });
  await bridge.dispatch('session.codexSpeed', { ...params, modelId: detail.modelId, tier: 'standard' }, capable);
  assert.deepEqual(writes, [{ session: 'dsh:session-1', model: 'a:b', tier: 'standard' }]);
  assert.ok(!calls.some(call => call.endpoint === 'session/selectModel'));
  values.modelSelection.next.provider = 'claude';
  assert.equal((await bridge.dispatch('session.open', params, capable)).codexSpeed, undefined);
});

test('opening the assistant reuses its scoped session and ignores caller-supplied identities', async () => {
  const id = 'dudu-assistant-existing';
  const { bridge, calls } = makeHarness({
    rows: [{ sessionId: id, title: 'Dudu', providerId: 'deepseek', status: 'idle', updatedAt: 123 }],
    assistantConversation: async () => ({ sessionId: id }),
  });
  const connection = { selectedSessionId: 'previous' };
  const first = await bridge.dispatch('assistant.open', { id: 'some-other-session' }, connection);
  const second = await bridge.dispatch('assistant.open', {}, connection);
  assert.deepEqual([first.id, second.id], [id, id]);
  assert.equal(first.isAssistant, true);
  assert.equal(connection.selectedSessionId, 'previous', 'resolving a delayed request must not switch the watched session');
  assert.equal(calls.some(({ endpoint }) => endpoint === 'session/create'), false);

  const unsupported = makeHarness().bridge;
  await assert.rejects(unsupported.dispatch('assistant.open', {}, {}), { code: 'UNSUPPORTED' });
  const unavailable = makeHarness({ assistantConversation: async () => ({ sessionId: null }) }).bridge;
  await assert.rejects(unavailable.dispatch('assistant.open', {}, {}), { code: 'UPSTREAM_UNAVAILABLE' });
});

test('a message to the assistant goes out as it is: a page that an older phone still sends with it is ignored, not rejected', async () => {
  const { bridge, calls } = makeHarness({
    assistant: { state: () => ({ sessionId: 'dudu-owned' }) },
  });
  await bridge.dispatch('session.send', { id: 'dudu-owned', text: 'with a page of an older phone', assistantContext: { page: 'issue', id: 7 } }, {});
  await bridge.dispatch('session.send', { id: 'dudu-owned', text: 'with a null', assistantContext: null }, {});
  await bridge.dispatch('session.send', { id: 'dudu-owned', text: 'plain' }, {});
  await bridge.dispatch('session.send', { id: 'normal', text: 'ordinary' }, {});
  assert.equal(calls.filter(({ endpoint }) => endpoint === 'session/prompt').length, 4);
});

test('a quick-sheet reply read closes its own source and preserves the main conversation watch and request identities', async () => {
  let closed = 0;
  let opened = 0;
  const data = Buffer.from('reply-image').toString('base64');
  const { bridge } = makeHarness({
    rows: [{ sessionId: 'session-1', title: 'Recipient', status: 'idle', updatedAt: 123, providerId: 'claude' }],
    assistant: {
      state: () => ({ sessionId: 'dudu-owned' }),
      issues: async () => ({ outcome: 'success', issue: { id: 7, session: 'dsh:session-1' } }),
    },
    streams: {
      'session/follow': () => {
        opened++;
        const source = iterable([{
          type: 'snapshot', cursor: 3, hasMore: false, projections: { values: {} },
          records: [
            surface('user/message', 1, 1, { id: 'owner', source: { kind: 'user', rpcId: 'sheet-request' }, content: [
              { type: 'text', text: 'hello' }, { type: 'image', mediaType: 'image/png', data, name: 'reply.png' },
            ] }),
            eventMessage('answer', 2, 'received'),
            surface('user/message', 3, 3, { id: 'file-only', source: { kind: 'user', rpcId: 'file-request' }, content: [
              { type: 'file', name: 'report.txt' },
            ] }),
          ],
        }]);
        return { ...source, dispose: async () => { closed += 1; await source.dispose(); } };
      },
    },
  });
  const connection = { selectedSessionId: 'dudu-owned', nativeWatchID: 'main-watch' };
  const value = await bridge.dispatch('assistant.reply.read', {
    sessionId: 'dudu-owned', id: 7, session: 'dsh:session-1',
  }, connection);
  assert.deepEqual(connection, { selectedSessionId: 'dudu-owned', nativeWatchID: 'main-watch' });
  assert.equal(closed, 1);
  assert.deepEqual(value.acceptedRequestIds, ['sheet-request', 'file-request']);
  assert.deepEqual(value.messages.map((message) => message.text), ['hello', 'received', '']);
  assert.deepEqual(value.messages[0].attachments, [{ kind: 'image', name: 'reply.png', id: 'owner:1', seq: 1 }]);
  assert.deepEqual(value.messages[2].attachments, [{ kind: 'file', name: 'report.txt' }]);
  assert.equal(JSON.stringify(value).includes(data), false, 'snapshots contain references only');
  assert.equal('approvals' in value || 'trace' in value || 'team' in value, false);
  const params = { sessionId: 'dudu-owned', id: 7, session: 'dsh:session-1', attachmentId: 'owner:1' };
  assert.deepEqual(await bridge.dispatch('assistant.reply.image', params, connection), { mediaType: 'image/png', data });
  await assert.rejects(bridge.dispatch('assistant.reply.image', { ...params, session: 'dsh:other' }, connection), { code: 'NOT_FOUND' });
  await assert.rejects(bridge.dispatch('assistant.reply.image', { ...params, attachmentId: '/private/file.png' }, connection), { code: 'NOT_FOUND' });
  assert.equal(closed, opened, 'all short-lived sources close, including failed image reads');
  assert.deepEqual(connection, { selectedSessionId: 'dudu-owned', nativeWatchID: 'main-watch' });
});

test('the phone asks for the quota the way the desktop icon does: the sheet opening is the ask, nothing else is accepted, and what the plugin has kept comes back with the outcome', async () => {
  const asked: unknown[] = [];
  const view = { providers: [{ id: 'claude', agent: 'claude', name: 'Claude', plan: 'Max', windows: [], readAt: 5 }], refreshing: true, readAt: 5 };
  const { bridge } = makeHarness({ assistant: { quota: async (options: unknown) => { asked.push(options); return view; } } });
  assert.deepEqual(await bridge.dispatch('quota.get', { ask: true }, {}), { outcome: 'success', ...view });
  await bridge.dispatch('quota.get', {}, {});
  assert.deepEqual(asked, [{ ask: true }, { ask: false }], 'looking is not asking');
  await assert.rejects(bridge.dispatch('quota.get', { ask: 'yes' }, {}), { code: 'BAD_REQUEST' });
  await assert.rejects(bridge.dispatch('quota.get', { ask: true, source: 'claude' }, {}), { code: 'BAD_REQUEST' }, 'no caller-chosen source');
  await assert.rejects(makeHarness().bridge.dispatch('quota.get', {}, {}), { code: 'UPSTREAM_UNAVAILABLE' });
});

test('assistant model changes use its own selector and reselecting a model preserves its effort', async () => {
  const selections = [];
  const { bridge, calls } = makeHarness({
    assistant: { state: () => ({ sessionId: 'dudu-owned' }), selectModel: (value) => { selections.push(value); } },
    projections: { modelSelection: { next: { provider: 'deepseek', model: 'chat', reasoningEffort: 'max' } } },
    responses: {
      'session/modelCatalog': { groups: [{
        id: 'deepseek', models: [{ id: 'chat', reasoning: { defaultEffort: 'high', efforts: [{ id: 'high' }, { id: 'max' }] } }],
      }] },
    },
  });
  const modelId = 'deepseek:chat';
  await bridge.dispatch('session.configure', { id: 'dudu-owned', modelId }, {});
  await bridge.dispatch('session.configure', { id: 'dudu-owned', modelId, reasoningEffort: 'high' }, {});
  assert.deepEqual(selections, [
    { provider: 'deepseek', model: 'chat', reasoningEffort: 'max' },
    { provider: 'deepseek', model: 'chat', reasoningEffort: 'high' },
  ]);
  assert.equal(calls.some(({ endpoint }) => endpoint === 'session/selectModel'), false);
  await bridge.dispatch('session.configure', { id: 'ordinary', modelId }, {});
  assert.equal(calls.filter(({ endpoint }) => endpoint === 'session/selectModel').length, 1);
});

test('a phone that declared catalog.version is answered the model catalog with its version, and "unchanged" while it holds that version', async () => {
  const { bridge } = makeHarness({
    responses: {
      'session/modelCatalog': { groups: [{ id: 'deepseek-official', name: 'API', models: [{ id: 'flash', name: 'Flash' }] }] },
    },
  });
  const client = { capabilities: ['catalog.version'] };
  const first: any = await bridge.dispatch('catalog.get', {}, { client });
  assert.equal(typeof first.version, 'string');
  assert.equal(first.models.length, 1);
  assert.deepEqual(await bridge.dispatch('catalog.get', { known: first.version }, { client }), { unchanged: true, version: first.version });
  const plain: any = await bridge.dispatch('catalog.get', { known: first.version }, {});
  assert.equal(plain.version, undefined, 'a phone that declared nothing is sent the catalog as before');
  assert.equal(plain.models.length, 1);
});

test('the model catalog retains each configured source when model names and local ids coincide', async () => {
  const { bridge, calls } = makeHarness({
    responses: {
      'session/modelCatalog': { groups: [
        { id: 'deepseek-account', name: 'Account', models: [{ id: 'flash', name: 'Flash' }] },
        { id: 'deepseek-official', name: 'API', models: [{ id: 'flash', name: 'Flash' }] },
      ] },
    },
  });
  const catalog = await bridge.dispatch('catalog.get', {}, {});
  assert.deepEqual(catalog.models.map(({ id, name, sourceID, sourceName }) => ({ id, name, sourceID, sourceName })), [
    { id: 'deepseek-account:flash', name: 'Flash', sourceID: 'deepseek-account', sourceName: 'Account' },
    { id: 'deepseek-official:flash', name: 'Flash', sourceID: 'deepseek-official', sourceName: 'API' },
  ]);
  assert.deepEqual(catalog.providers.map(({ id, modelIds }) => ({ id, modelIds })), [
    { id: 'deepseek', modelIds: ['deepseek-account:flash', 'deepseek-official:flash'] },
  ], 'agent family and configured model source remain distinct');
  await bridge.dispatch('session.configure', { id: 'ordinary', modelId: catalog.models[1].id }, {});
  assert.deepEqual(calls.find(({ endpoint }) => endpoint === 'session/selectModel')?.args[0], {
    sessionId: 'ordinary', provider: 'deepseek-official', model: 'flash',
  });
});

test('Typert adapter uses the owner peer and only invokes named allowlisted endpoints', async () => {
  const peer = { principal: { kind: 'owner' } };
  const invocations = [];
  const streams = [];
  const gateway = {
    async invoke(request) {
      invocations.push(request);
      return { ok: true, value: [] };
    },
    async stream(request) {
      streams.push(request);
      return iterable([]);
    },
  };
  const rpc = createTypertRpcAdapter({ gateway, peer });

  await rpc.call('/api', 'pluginManager/listPlugins');
  await rpc.open('/api', 'session/follow', {
    address: { kind: 'session', sessionId: 'session-1' },
    assistantStream: true,
  });

  assert.deepEqual(invocations[0], {
    namespace: 'pluginManager',
    method: 'listPlugins',
    args: {},
    peer,
    signal: undefined,
  });
  assert.deepEqual(streams[0], {
    namespace: 'session',
    method: 'follow',
    args: {
      request: {
        address: { kind: 'session', sessionId: 'session-1' },
        assistantStream: true,
      },
    },
    peer,
    signal: undefined,
  });
  await rpc.open('/api', 'session/control');
  assert.deepEqual(streams.at(-1), {
    namespace: 'session', method: 'control', args: {}, peer, signal: undefined,
  });
  const attachment = {
    attachmentId: 'opaque-image', mediaType: 'image/png', bytes: 4, width: 1, height: 1,
  };
  await rpc.call('/api', 'session/attachment', { sessionId: 'session-1', attachment });
  assert.deepEqual(invocations.at(-1), {
    namespace: 'session', method: 'attachment',
    args: { request: { sessionId: 'session-1', attachment } }, peer, signal: undefined,
  });
  await rpc.call('/api', 'session/updateQueue', {
    sessionId: 'session-1', itemId: 'queued', action: { kind: 'remove' },
  });
  assert.deepEqual(invocations.at(-1).args, {
    request: { sessionId: 'session-1', itemId: 'queued', action: { kind: 'remove' } },
  });
  await rpc.call('/api', 'skills/list', { sessionId: 'dudu-owned' });
  assert.deepEqual(invocations.at(-1), {
    namespace: 'skills', method: 'list', args: { request: { sessionId: 'dudu-owned' } }, peer, signal: undefined,
  });
  for (const method of ['list', 'follow', 'kill']) {
    const request = { sessionId: 'session-1', ...(method === 'list' ? {} : { jobId: 'job-1' }) };
    if (method === 'kill') await rpc.call('/api', `job/${method}`, request);
    else await rpc.open('/api', `job/${method}`, request);
    assert.deepEqual((method === 'kill' ? invocations : streams).at(-1), {
      namespace: 'job', method, args: { request }, peer, signal: undefined,
    });
  }
  await rpc.call('/api', 'session/state', { sessionId: 'child' });
  assert.deepEqual(invocations.at(-1).args, { request: { sessionId: 'child' } });
  await assert.rejects(rpc.call('/api', 'arbitrary/execute'), { code: 'UNSUPPORTED' });
  assert.throws(() => createTypertRpcAdapter({
    gateway,
    peer: { principal: { kind: 'user' } },
  }), /owner-scoped/);
});

test('Typert RPC adapts the removed session model catalog API to the current host service', async () => {
  const catalog = { groups: [{ id: 'codex', models: [{ id: 'gpt-6-luna' }] }] };
  const invocations = [];
  const rpc = createTypertRpcAdapter({
    peer: { principal: { kind: 'owner' } },
    modelCatalog: async () => catalog,
    gateway: {
      async invoke(request) { invocations.push(request); return { ok: true, value: null }; },
      async stream() { return iterable([]); },
    },
  });
  assert.equal(await rpc.call('/api', 'session/modelCatalog'), catalog);
  assert.deepEqual(invocations, []);
  await assert.rejects(rpc.call('/api', 'session/modelCatalog', {}), { code: 'BAD_REQUEST' });
});

test('Typert RPC asks DSH 0.4 for the search stream that replaced session/search, and DSH 0.3 for the old method', async () => {
  const build = (methods) => {
    const asked = [];
    const unavailable = () => Object.assign(new Error('no active Remote method'), { code: 'gateway/invocation-unavailable' });
    const rpc = createTypertRpcAdapter({
      peer: { principal: { kind: 'owner' } },
      gateway: {
        async invoke({ method, args }) { asked.push(method); if (!methods[method]) throw unavailable(); return methods[method](args); },
        async stream({ method, args }) { asked.push(method); if (!methods[method]) throw unavailable(); return iterable(methods[method](args)); },
      },
    });
    return { rpc, asked };
  };
  const current = build({
    searchStream: () => [{ type: 'matches', items: [{ sessionId: 'a', snippet: 'one' }] }, { type: 'matches', items: [{ sessionId: 'b', snippet: 'two' }] }, { type: 'done', hasMore: true }],
  });
  assert.deepEqual(await current.rpc.call('/api', 'session/search', { query: 'x' }), { items: [{ sessionId: 'a', snippet: 'one' }, { sessionId: 'b', snippet: 'two' }], hasMore: true });
  await current.rpc.call('/api', 'session/search', { query: 'x' });
  assert.deepEqual(current.asked, ['search', 'searchStream', 'searchStream'], 'the removed name is tried once');

  const older = build({ search: () => ({ items: [], hasMore: false }), searchStream: () => { throw new Error('not asked'); } });
  await older.rpc.call('/api', 'session/search', { query: 'x' });
  assert.deepEqual(older.asked, ['search']);
});

test('Typert diagnostics distinguish invocation, opening and iteration failures while keeping public errors safe', async () => {
  const failures = [];
  const upstream = Object.assign(new Error('private upstream detail'), { code: 'host/internal' });
  let failOpen = true;
  const rpc = createTypertRpcAdapter({
    peer: { principal: { kind: 'owner' } },
    diagnostics: { failure(value) { failures.push(value); } },
    gateway: {
      async invoke() { throw upstream; },
      async stream() {
        if (failOpen) throw upstream;
        return { async *[Symbol.asyncIterator]() { throw upstream; } };
      },
    },
  });
  await assert.rejects(rpc.call('/api', 'session/list'), { code: 'UPSTREAM_UNAVAILABLE' });
  await assert.rejects(rpc.open('/api', 'session/control'), { code: 'UPSTREAM_UNAVAILABLE' });
  failOpen = false;
  const stream = await rpc.open('/api', 'session/follow', { address: { kind: 'session', sessionId: 's' } });
  await assert.rejects(stream[Symbol.asyncIterator]().next(), (error) => {
    assert.equal(error.code, 'UPSTREAM_UNAVAILABLE');
    assert.doesNotMatch(error.message, /private/);
    return true;
  });
  assert.deepEqual(failures.map(({ endpoint, stage, error }) => [endpoint, stage, error.code]), [
    ['session/list', 'invoke', 'host/internal'],
    ['session/control', 'open', 'host/internal'],
    ['session/follow', 'next', 'host/internal'],
  ]);
  // A conversation DSH does not have is told as such (2026-12-14), still without DSH's own words.
  const missing = createTypertRpcAdapter({
    peer: { principal: { kind: 'owner' } },
    gateway: { async invoke() { throw upstream; }, async stream() { return { async *[Symbol.asyncIterator]() { throw Object.assign(new Error('private session "s" not found'), { code: 'session/not-found' }); } }; } },
  });
  const gone = await missing.open('/api', 'session/follow', { address: { kind: 'session', sessionId: 's' } });
  await assert.rejects(gone[Symbol.asyncIterator]().next(), (error) => {
    assert.equal(error.code, 'NOT_FOUND');
    assert.doesNotMatch(error.message, /private/);
    return true;
  });
});

test('native session search uses DSH content search and returns bounded visible conversation snippets', async () => {
  const { bridge, calls } = makeHarness({
    rows: [
      { sessionId: 'session-1', title: '手机交互', updatedAt: 123 },
      { sessionId: 'blank', title: '新任务', blank: true },
    ],
    responses: {
      'session/search': {
        items: [
          { sessionId: 'session-1', snippet: '长按说话' + '🐋'.repeat(300) },
          { sessionId: 'session-1', snippet: 'duplicate' },
          { sessionId: 'unknown', snippet: 'not visible in the list' },
          { sessionId: 'blank', snippet: 'blank conversations stay hidden' },
        ],
        hasMore: true,
      },
    },
  });
  const result = await bridge.dispatch('session.search', { query: '  长按说话  ' }, {});
  assert.equal(result.items.length, 1);
  assert.equal(result.items[0].session.id, 'session-1');
  assert.equal(result.items[0].session.title, '手机交互');
  assert.equal([...result.items[0].snippet].length, 240);
  assert.equal(result.hasMore, true);
  assert.deepEqual(calls.find((call) => call.endpoint === 'session/search')?.args, [{ query: '长按说话' }]);
  assert.equal(calls.some((call) => ['session/follow', 'session/prompt'].includes(call.endpoint)), false);
});

test('a phone that declared sessions.version is told the version of the session list and is not sent the same list twice; any other phone gets the array as always', async () => {
  const rows = [
    { sessionId: 'a', title: '一', providerId: 'claude', updatedAt: 1 },
    { sessionId: 'b', title: '二', providerId: 'codex', updatedAt: 2 },
  ];
  const { bridge } = makeHarness({ rows });
  const modern = { authenticated: true, deviceId: 'd', closed: false, client: { platform: 'ios', capabilities: ['sessions.version'] } } as any;

  // An app that declared nothing (App Store build 143) gets the array it always did, whatever it sends.
  const plain: any = await bridge.dispatch('session.list', { known: 'whatever' }, {});
  assert.ok(Array.isArray(plain));
  assert.deepEqual(plain.map((session: any) => session.id).sort(), ['a', 'b']);
  // The first answer is the list in an object, with its version; sent back as `known`, the answer is "unchanged" and nothing else.
  const first: any = await bridge.dispatch('session.list', {}, modern);
  assert.match(first.version, /^[0-9a-f]{16}$/);
  assert.deepEqual(first.sessions, plain);
  assert.deepEqual(await bridge.dispatch('session.list', { known: first.version }, modern), { unchanged: true, version: first.version });
  // A version the computer does not have, or a value that is no version, gets the list again.
  assert.deepEqual(await bridge.dispatch('session.list', { known: '0000000000000000' }, modern), first);
  assert.deepEqual(await bridge.dispatch('session.list', { known: 7 as any }, modern), first);
});

test('a phone that declared sessions.archived is sent only the conversations that are not archived, and the archived ones only when it asks, each with its own version', async () => {
  const rows = [
    { sessionId: 'live-a', title: '一', providerId: 'claude', updatedAt: 1 },
    { sessionId: 'live-b', title: '二', providerId: 'codex', updatedAt: 2 },
    { sessionId: 'old-a', title: '旧一', providerId: 'claude', updatedAt: 3, archived: true },
    { sessionId: 'old-b', title: '旧二', providerId: 'codex', updatedAt: 4, archived: true },
  ];
  const { bridge } = makeHarness({ rows });
  const ids = (answer: any) => answer.sessions.map((session: any) => session.id).sort();
  const versionOnly = { authenticated: true, deviceId: 'd', closed: false, client: { platform: 'ios', capabilities: ['sessions.version'] } } as any;
  const split = { authenticated: true, deviceId: 'd', closed: false, client: { platform: 'ios', capabilities: ['sessions.version', 'sessions.archived'] } } as any;

  // A phone that knows versions but not the split keeps getting every row (the app of this morning).
  assert.deepEqual(ids(await bridge.dispatch('session.list', {}, versionOnly)), ['live-a', 'live-b', 'old-a', 'old-b']);
  // The one that declared the split gets the live rows, and the archived rows only when it says so.
  const live: any = await bridge.dispatch('session.list', {}, split);
  assert.deepEqual(ids(live), ['live-a', 'live-b']);
  assert.deepEqual(ids(await bridge.dispatch('session.list', { archived: false }, split)), ['live-a', 'live-b']);
  const archived: any = await bridge.dispatch('session.list', { archived: true }, split);
  assert.deepEqual(ids(archived), ['old-a', 'old-b']);
  assert.deepEqual(await bridge.dispatch('session.summary', { id: 'old-a' }, split), archived.sessions.find((row: any) => row.id === 'old-a'));
  assert.notEqual(live.version, archived.version, 'each of the two lists has its own version');
  // Each version is "unchanged" for its own list, and a version of the other list is not.
  assert.deepEqual(await bridge.dispatch('session.list', { known: live.version }, split), { unchanged: true, version: live.version });
  assert.deepEqual(await bridge.dispatch('session.list', { archived: true, known: archived.version }, split), { unchanged: true, version: archived.version });
  assert.deepEqual(await bridge.dispatch('session.list', { known: archived.version }, split), live);
});

test('a phone that declared sessions.delta and holds a remembered version is sent only the rows that changed since; any other phone is sent the list', async () => {
  const rows: any[] = [
    { sessionId: 'a', title: '一', providerId: 'claude', updatedAt: 1 },
    { sessionId: 'b', title: '二', providerId: 'codex', updatedAt: 2 },
    { sessionId: 'c', title: '三', providerId: 'codex', updatedAt: 3, archived: true },
  ];
  const { bridge } = makeHarness({ rows });
  const phone = (...capabilities: string[]) => ({ authenticated: true, deviceId: 'd', closed: false, client: { platform: 'ios', capabilities: ['sessions.version', 'sessions.archived', ...capabilities] } }) as any;
  const delta = phone('sessions.delta');
  const whole = phone();

  const first: any = await bridge.dispatch('session.list', {}, delta);
  assert.deepEqual(first.sessions.map((session: any) => session.id).sort(), ['a', 'b']);
  // One conversation is renamed and one is new.
  rows[1].title = '二改';
  rows.push({ sessionId: 'd', title: '四', providerId: 'claude', updatedAt: 4 });
  await bridge.dispatch('session.pin', { id: 'a', pinned: false }, {});
  const changed: any = await bridge.dispatch('session.list', { known: first.version }, delta);
  assert.equal(changed.sessions, undefined, 'the list itself is not sent again');
  assert.equal(changed.delta.base, first.version);
  assert.deepEqual(changed.delta.upserts.map((item: any) => item.row.id), ['b', 'd']);
  assert.deepEqual(changed.delta.removed, []);
  assert.equal(changed.delta.count, 3);
  // Applying it to the list the phone held gives the list the computer has now.
  const now: any = await bridge.dispatch('session.list', {}, whole);
  assert.equal(now.version, changed.version);
  assert.deepEqual(applyListDelta(first.sessions, changed.delta), now.sessions);
  // A phone that did not declare it, one with a version the computer does not remember, and one that holds the current version are answered as before.
  assert.deepEqual(await bridge.dispatch('session.list', { known: first.version }, whole), now);
  assert.deepEqual(await bridge.dispatch('session.list', { known: '0000000000000000' }, delta), now);
  assert.deepEqual(await bridge.dispatch('session.list', { known: changed.version }, delta), { unchanged: true, version: changed.version });
});

test('native sidebar and search hide subagents while keeping ordinary forks and team access', async () => {
  const children = ['dudu-native-child-claude', 'host-child'];
  const rows = [
    { sessionId: 'parent', title: '新对话', providerId: 'claude', updatedAt: 123 },
    { sessionId: 'fork', title: 'Fork', providerId: 'codex', parentSessionId: 'parent', updatedAt: 124 },
    ...children.map((sessionId) => ({
      sessionId, origin: 'subagent', parentSessionId: 'parent', blank: false, updatedAt: 125,
    })),
  ];
  const { bridge, calls } = makeHarness({
    rows,
    responses: {
      'session/search': { items: rows.map(({ sessionId }) => ({ sessionId, snippet: 'matching content' })) },
      'session/projections': ({ sessionId }) => ({ values: sessionId === 'parent'
        ? { subagentCatalog: children.map((id) => ({ id, label: 'Research', mode: 'one-shot' })) }
        : { subagent: { mode: 'one-shot' }, modelSelection: { lastUsed: { provider: 'dudu-claude-child', model: 'sonnet' } } } }),
    },
  });

  const listed = await bridge.dispatch('session.list', {}, {});
  assert.deepEqual(listed.map((session) => session.id), ['parent', 'fork']);
  const searched = await bridge.dispatch('session.search', { query: 'matching' }, {});
  assert.deepEqual(searched.items.map(({ session }) => session.id), ['parent', 'fork']);
  assert.equal(calls.some(({ endpoint }) => endpoint === 'session/projections'), false,
    'hidden children must not trigger sidebar decoration reads');

  const team = await bridge.dispatch('session.team', { id: 'parent' }, {});
  assert.deepEqual(team.members.map(({ id }) => id), ['parent', ...children]);
  for (const member of team.members.slice(1)) {
    assert.equal(member.canOpen, true);
    assert.deepEqual(member.session.subagent, { parentSessionId: 'parent', mode: 'one-shot' });
  }
  assert.equal(calls.some(({ endpoint }) => ['session/create', 'session/prompt', 'session/delete'].includes(endpoint)), false);
});

test('native session search rejects blank, oversized and non-text queries before reaching DSH', async () => {
  const { bridge, calls } = makeHarness();
  for (const query of ['', '  ', 'a'.repeat(501), 17, null]) {
    await assert.rejects(bridge.dispatch('session.search', { query }, {}), { code: 'BAD_REQUEST' });
  }
  assert.deepEqual(calls, []);
});

test('watch preserves attempt, revision, index, emits watchId, and streams text/reasoning deltas with tool trace', async () => {
  const snapshot = {
    type: 'snapshot',
    records: [],
    projections: { values: {} },
    assistantStream: {
      revision: 0,
      activeAttempt: {
        attemptId: 'attempt-A',
        nextIndex: 2,
        stream: [
          { index: 0, chunk: { type: 'block-start', index: 0, blockType: 'text' } },
          { index: 1, chunk: { type: 'text-delta', index: 0, text: 'old' } },
        ],
      },
    },
  };
  const frames = [
    { type: 'assistant-stream', frame: { type: 'chunk', attemptId: 'attempt-B', revision: 0, index: 2, chunk: { type: 'text-delta', index: 0, text: 'wrong attempt' } } },
    { type: 'assistant-stream', frame: { type: 'chunk', attemptId: 'attempt-A', revision: -1, index: 2, chunk: { type: 'text-delta', index: 0, text: 'old revision' } } },
    { type: 'assistant-stream', frame: { type: 'chunk', attemptId: 'attempt-A', revision: 0, index: 2, chunk: { type: 'text-delta', index: 0, text: '-new' } } },
    { type: 'assistant-stream', frame: { type: 'chunk', attemptId: 'attempt-A', revision: 0, index: 2, chunk: { type: 'text-delta', index: 0, text: 'duplicate' } } },
    { type: 'assistant-stream', frame: { type: 'chunk', attemptId: 'attempt-A', revision: 0, index: 4, chunk: { type: 'text-delta', index: 0, text: 'gap' } } },
    { type: 'assistant-stream', frame: { type: 'chunk', attemptId: 'attempt-A', revision: 0, index: 3, chunk: { type: 'block-start', index: 1, blockType: 'reasoning' } } },
    { type: 'assistant-stream', frame: { type: 'chunk', attemptId: 'attempt-A', revision: 0, index: 4, chunk: { type: 'reasoning-delta', index: 1, text: 'thinking' } } },
    { type: 'assistant-stream', frame: { type: 'chunk', attemptId: 'attempt-A', revision: 0, index: 5, chunk: { type: 'tool-call-delta', index: 2, id: 'tool-1', name: 'search' } } },
  ];
  const { bridge } = makeHarness({ snapshot, followFrames: frames, followDelayMs: 250 });
  const events = [];
  const connection = {
    closed: false,
    watchGeneration: 7,
    setWatch(cancel, generation) {
      this.cancel = cancel;
      return generation === this.watchGeneration;
    },
    sendEvent(topic, params) { events.push({ topic, params }); },
  };
  const initial = await bridge.dispatch('session.watch', {
    id: 'session-1',
    watchId: 'a2f7f43c-b843-4e16-b82f-bbc2e27d82b0',
  }, connection, { watchGeneration: 7 });
  assert.equal(initial.watchId, undefined);

  await new Promise((resolve) => setTimeout(resolve, 150));
  await connection.cancel();
  assert.equal(events.length, 1);
  assert.equal(events[0].topic, 'session.snapshot');
  assert.equal(events[0].params.watchId, 'a2f7f43c-b843-4e16-b82f-bbc2e27d82b0');
  const live = events[0].params.messages.find((message) => message.id === 'live:attempt-A');
  assert.equal(live.text, 'old-new');
  assert.equal(live.reasoning, 'thinking');
  assert.equal(events[0].params.trace.some((entry) => entry.id === 'tool:tool-1'), true);
  await assert.rejects(
    bridge.dispatch('session.watch', { id: 'session-1', watchId: 'not-a-uuid' }, connection, {
      watchGeneration: 8,
    }),
    { code: 'BAD_REQUEST' },
  );
});

test('a live reply says when its text is finished, which the stream knows before the host has recorded the message', async () => {
  const live = async (chunks: any[]) => {
    const { bridge } = makeHarness({ snapshot: {
      type: 'snapshot', records: [], projections: { values: {} },
      assistantStream: { revision: 0, activeAttempt: { attemptId: 'attempt-A', nextIndex: chunks.length, stream: chunks.map((chunk, index) => ({ index, chunk })) } },
    } });
    return (await bridge.dispatch('session.open', { id: 'session-1', transcript: true }, {})).transcript.live;
  };
  const written = [{ type: 'block-start', index: 0, blockType: 'text' }, { type: 'text-delta', index: 0, text: 'Done **now**' }];
  const ended = { type: 'block-end', index: 0, block: { type: 'text', text: 'Done **now**' } };
  assert.equal((await live(written)).complete, undefined, 'still being written: an app draws it as streaming');
  assert.deepEqual(await live([...written, ended]), { id: 'live:attempt-A', text: 'Done **now**', complete: true });
  const next = [{ type: 'block-start', index: 1, blockType: 'text' }, { type: 'text-delta', index: 1, text: ' more' }];
  assert.equal((await live([...written, ended, ...next])).complete, undefined, 'a block that follows is not finished yet');
});

test('a harness turn open only for its background work is told to the phone, and its reply is final (owner, 2026-11-23)', async () => {
  const open = async (backgroundOnly: boolean) => {
    const { bridge } = makeHarness({
      foreground: { backgroundOnly: (id: string) => backgroundOnly && id === 'session-1' },
      snapshot: {
        type: 'snapshot', records: [], projections: { values: {} },
        assistantStream: { revision: 0, activeAttempt: { attemptId: 'attempt-A', nextIndex: 2, stream: [
          { index: 0, chunk: { type: 'block-start', index: 0, blockType: 'text' } },
          { index: 1, chunk: { type: 'text-delta', index: 0, text: 'Done **now**' } },
        ] } },
      },
    });
    return bridge.dispatch('session.open', { id: 'session-1', transcript: true }, {});
  };
  const waiting = await open(true);
  assert.equal(waiting.session.status, 'running', 'an app that does not know the field keeps drawing it as before');
  assert.equal(waiting.session.backgroundOnly, true);
  assert.equal(waiting.transcript.live.complete, true);
  const answering = await open(false);
  assert.equal(answering.session.backgroundOnly, undefined);
  assert.equal(answering.transcript.live.complete, undefined);
});

test('chat follows human source and append-origin messages without showing injected context or model replacements', async () => {
  const record = (type, seq, data, surfaceOp = 'append') => ({
    type: 'event', event: { type, seq, time: seq, surfaceOp, data },
  });
  const contextText = 'Time sampled while preparing turn 74, step 16';
  const visibleUser = (id, content) => ({ id, role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: content }] });
  const { bridge } = makeHarness({
    snapshot: {
      type: 'snapshot', projections: { values: {} },
      records: [
        record('user/message', 1, visibleUser('human-1', 'Continue')),
        record('user/message', 2, {
          ...visibleUser('clock', contextText),
          source: {
            kind: 'time-context', form: 'snapshot',
            sections: [{ name: 'time-context', text: contextText }],
          },
        }),
        record('developer/message', 3, { message: { id: 'developer', content: [{ type: 'text', text: 'Internal instructions' }] } }),
        record('system/message', 4, { message: { id: 'system', content: [{ type: 'text', text: 'System prompt' }] } }),
        record('user/message', 5, {
          ...visibleUser('compact', 'Model summary'), source: { kind: 'compact-checkpoint' },
        }, { op: 'replace', startSeq: 1, endSeq: 4 }),
        eventMessage('reply', 6, 'Visible answer'),
        record('user/message', 7, visibleUser('human-2', contextText)),
        record('assistant/message', 8, {
          message: { id: 'replacement', content: [{ type: 'text', text: 'Replacement answer' }] },
        }, { op: 'replace', startSeq: 6, endSeq: 6 }),
        record('user/message', 9, {
          id: 'tools-changed', source: { kind: 'plugin' },
          content: [
            { type: 'text', text: 'Hidden model context' },
            { type: 'tool-addition', toolName: 'search' },
            { type: 'tool-removal', toolName: 'old-tool' },
          ],
        }),
      ],
    },
  });
  const detail = await bridge.dispatch('session.open', { id: 'session-1' }, {});
  assert.deepEqual(detail.messages.map(({ id, role, text }) => ({ id, role, text })), [
    { id: 'human-1', role: 'user', text: 'Continue' },
    { id: 'reply', role: 'assistant', text: 'Visible answer' },
    { id: 'human-2', role: 'user', text: contextText },
    { id: 'tools-changed', role: 'notice', text: '已添加工具 search\n已移除工具 old-tool\n' },
  ]);
});

test('tool and reasoning process does not consume chat history rows and completed turns retain their final answer', async () => {
  const record = (type, seq, data) => ({
    type: 'event', event: { type, seq, time: seq, surfaceOp: 'append', data },
  });
  const records = [record('user/message', 1, {
    id: 'question', source: { kind: 'user' }, content: [{ type: 'text', text: 'Check the project' }],
  })];
  for (let index = 0; index < 110; index++) {
    records.push(record('assistant/message', 2 + index * 3, {
      turn: 1, step: index + 1,
      message: { id: `call-${index}`, content: [
        { type: 'tool-call', id: `tool-${index}`, name: 'check' },
        { type: 'reasoning', text: 'Internal reasoning' },
      ] },
    }));
    records.push(record('tool/result', 3 + index * 3, {
      turn: 1, step: index + 1,
      message: { id: `result-${index}`, toolCallId: `tool-${index}`, content: [{ type: 'text', text: 'Process output' }] },
    }));
    records.push(record('user/message', 4 + index * 3, {
      id: `injected-${index}`, source: { kind: 'plugin', name: 'context' },
      content: [{ type: 'text', text: 'Internal context' }],
    }));
  }
  records.push(record('assistant/message', 400, {
    turn: 1, step: 111,
    message: { id: 'progress', content: [{ type: 'text', text: 'Checking the result' }] },
  }));
  records.push(record('assistant/message', 401, {
    turn: 1, step: 112,
    message: { id: 'answer', content: [
      { type: 'reasoning', text: 'Answer reasoning' },
      { type: 'text', text: 'The project is ready' },
    ] },
  }));
  records.push(record('turn/end', 402, { turn: 1 }));
  const { bridge } = makeHarness({
    snapshot: { type: 'snapshot', records, projections: { values: {} } },
  });
  const detail = await bridge.dispatch('session.open', { id: 'session-1' }, {});
  assert.deepEqual(detail.messages.map((message) => message.id), ['question', 'answer']);
  assert.equal(detail.messages[1].reasoning, 'Answer reasoning');
  assert.equal(detail.messages[1].process, 'Checking the result');
  assert.equal(detail.session.status, 'idle');
  assert.equal(detail.trace.length, 110);
  assert.ok(detail.trace.every((item) => item.subtitle === '已完成' && !item.enabled));
  assert.ok(detail.messages.every((item) => Object.keys(item).every((key) => !key.startsWith('_'))));
});

test('interrupted turns and a turn ending after a tool step preserve visible assistant progress', async () => {
  const record = (type, seq, data) => ({
    type: 'event', event: { type, seq, time: seq, surfaceOp: 'append', data },
  });
  for (const reason of ['aborted', 'interrupted', 'error', 'interleaved']) {
    const { bridge } = makeHarness({
      snapshot: {
        type: 'snapshot', projections: { values: {} },
        records: [
          record('assistant/message', 1, { turn: 1, step: 1, message: { id: 'first', content: [{ type: 'text', text: 'First update' }] } }),
          ...(reason === 'interleaved' ? [record('user/message', 2, {
            id: 'steering', source: { kind: 'user' }, content: [{ type: 'text', text: 'Please adjust' }],
          })] : []),
          record('assistant/message', 2, { turn: 1, step: 2, message: { id: 'second', content: [{ type: 'text', text: 'Second update' }] } }),
          record('turn/end', 3, { turn: 1, reason: { kind: reason === 'interleaved' ? 'completed' : reason } }),
        ],
      },
    });
    const detail = await bridge.dispatch('session.open', { id: 'session-1' }, {});
    assert.deepEqual(detail.messages.map((message) => message.id),
      reason === 'interleaved' ? ['first', 'steering', 'second'] : ['first', 'second'], reason);
  }
  const { bridge } = makeHarness({
    snapshot: {
      type: 'snapshot', projections: { values: {} },
      records: [
        record('assistant/message', 1, { turn: 2, step: 1, message: { id: 'first', content: [{ type: 'text', text: 'First update' }] } }),
        record('assistant/message', 2, { turn: 2, step: 2, message: { id: 'second', content: [{ type: 'text', text: 'Second update' }] } }),
        record('assistant/message', 3, { turn: 2, step: 3, message: { id: 'call', content: [{ type: 'tool-call', id: 'check', name: 'check' }] } }),
        record('turn/end', 4, { turn: 2, reason: { kind: 'completed' } }),
      ],
    },
  });
  const detail = await bridge.dispatch('session.open', { id: 'session-1' }, {});
  assert.deepEqual(detail.messages.map((message) => message.id), ['first', 'second']);
});

test('stream disposal settles a pending iterator.next before iterator.return', async () => {
  const events = [];
  let pendingNextResolve;
  let pendingReturnResolve;
  let disposed = false;
  const snapshot = { type: 'snapshot', records: [], projections: { values: {} } };
  const rpc = {
    async call(_channel, endpoint) {
      if (endpoint === 'session/list') {
        return { items: [{ sessionId: 'session-1', workspaceId: 'workspace-1' }] };
      }
      throw new Error(`unexpected RPC method: ${endpoint}`);
    },
    async open(_channel, endpoint) {
      if (endpoint === 'session/control') return iterable([], 0, true);
      if (endpoint !== 'session/follow') throw new Error(`unexpected stream endpoint: ${endpoint}`);
      let first = true;
      return {
        [Symbol.asyncIterator]() {
          return {
            next() {
              if (first) {
                first = false;
                return Promise.resolve({ value: snapshot, done: false });
              }
              return new Promise((resolve) => { pendingNextResolve = resolve; });
            },
            return() {
              events.push('iterator.return');
              if (!disposed) return new Promise((resolve) => { pendingReturnResolve = resolve; });
              return Promise.resolve({ done: true });
            },
          };
        },
        async dispose() {
          events.push('dispose');
          disposed = true;
          pendingNextResolve?.({ done: true });
          pendingReturnResolve?.({ done: true });
        },
      };
    },
  };
  const bridge = createNativeBridge({ rpc });
  const connection = {
    closed: false,
    watchGeneration: 1,
    setWatch(cancel, generation) {
      this.cancel = cancel;
      return generation === this.watchGeneration;
    },
    sendEvent() {},
  };

  await bridge.dispatch('session.watch', { id: 'session-1' }, connection, { watchGeneration: 1 });
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(typeof pendingNextResolve, 'function');

  let timer;
  const closed = await Promise.race([
    connection.cancel().then(() => true),
    new Promise((resolve) => { timer = setTimeout(() => resolve(false), 250); }),
  ]);
  clearTimeout(timer);
  if (!closed) {
    pendingNextResolve?.({ done: true });
    pendingReturnResolve?.({ done: true });
    await connection.cancel();
  }

  assert.equal(closed, true, 'stream close waited on iterator.return before disposing');
  assert.deepEqual(events.slice(0, 2), ['dispose', 'iterator.return']);
});

function commandHarness(handlers = {}, options = {}) {
  const calls = [];
  const rpc = {
    async call(channel, endpoint, ...args) {
      calls.push({ channel, endpoint, args });
      if (handlers[endpoint]) return handlers[endpoint](...args);
      return {};
    },
    async open() {
      throw new Error('unexpected stream');
    },
  };
  return { bridge: createNativeBridge({ rpc, ...options }), calls };
}

const connection = () => ({ selectedSessionId: 'session-1', stopWatch: async () => {} });

test('phone commands reject anything outside the allowlist and report DSH errors verbatim', async () => {
  const { bridge, calls } = commandHarness({
    'commands/execute': () => ({ commandId: 'c2', result: { kind: 'error', text: 'Compaction cancelled.' } }),
  });

  for (const params of [
    { command: 'export' },
    { command: 'permission', argument: 'full' },
    { command: '/goal' },
    { command: 'goal stop' },
    { command: 7 },
    { command: 'compact', argument: 'now' },
    { command: 'goal', argument: 'x'.repeat(4001) },
    { command: 'goal', argument: 'bad\u0000byte' },
    { command: 'goal', argument: 12 },
  ]) {
    await assert.rejects(
      bridge.dispatch('session.command', params, connection()),
      (error) => ['UNSUPPORTED', 'BAD_REQUEST'].includes(error.code),
      JSON.stringify(params),
    );
  }
  await assert.rejects(
    bridge.dispatch('session.command', { command: 'goal' }, {}),
    { code: 'BAD_REQUEST' },
  );
  assert.deepEqual(calls, []);

  assert.deepEqual(await bridge.dispatch('session.command', { command: 'compact' }, connection()), {
    kind: 'error',
    text: 'Compaction cancelled.',
  });
});

test('file upload stages exact bytes for the session and returns only the opaque receipt', async () => {
  assert.ok(NATIVE_METHODS.includes('file.upload'));
  const data = Buffer.from('hello report').toString('base64');
  const { bridge, calls } = commandHarness({
    'fileUploads/upload': () => ({
      receiptId: 'receipt-1',
      file: { attachmentId: 'a1', name: 'report.txt', bytes: 12 },
    }),
  });

  assert.deepEqual(
    await bridge.dispatch('file.upload', { name: 'dir/report.txt', data }, connection()),
    { receiptId: 'receipt-1', name: 'report.txt', bytes: 12 },
  );
  assert.deepEqual(calls[0].args, ['session-1', { data, name: 'dir_report.txt' }]);

  const bad = [
    { data: '' },
    { data: 'not base64!' },
    { data: Buffer.from('x').toString('base64').slice(0, -1) },
    { data: 12 },
    { data: Buffer.alloc(16 * 1024 * 1024 + 1).toString('base64') },
  ];
  for (const params of bad) {
    await assert.rejects(
      bridge.dispatch('file.upload', { name: 'x', ...params }, connection()),
      { code: 'INVALID_ATTACHMENT' },
      JSON.stringify(params).slice(0, 80),
    );
  }
  await assert.rejects(bridge.dispatch('file.upload', { data }, {}), { code: 'BAD_REQUEST' });
  assert.equal(calls.length, 1);
});

test('binary uploads require the selected session and return only its DSH receipt', async () => {
  let uploaded = 0;
  const { bridge } = makeHarness({ fileTransfers: {
    async upload({ sessionId, name, data }) {
      assert.equal(sessionId, 'session-1');
      assert.equal(name, 'large.mov');
      let bytes = 0;
      for await (const chunk of data) bytes += chunk.length;
      uploaded++;
      return { receiptId: 'source-receipt', file: { attachmentId: 'private', name, bytes } };
    },
  } });
  const conn = { selectedSessionId: 'session-1', closed: false };
  const source = async function* () { yield Buffer.alloc(64 * 1024); };
  await assert.rejects(bridge.uploadFile({ id: 'other' }, source(), conn), { code: 'NOT_FOUND' });
  const result = await bridge.uploadFile({ id: 'session-1', name: 'large.mov' }, source(), conn);
  assert.deepEqual(result, { receiptId: 'source-receipt', name: 'large.mov', bytes: 64 * 1024 });
  conn.closed = true;
  await assert.rejects(bridge.uploadFile({ id: 'session-1' }, source(), conn), { code: 'NOT_FOUND' });
  assert.equal(uploaded, 1);
});

test('native submission receipts preserve the caller request identity and reject malformed identities', async () => {
  const { bridge, calls } = commandHarness();
  const requestId = 'ec1cc965-9896-43b4-995d-65c6d8d53b75';
  assert.deepEqual(await bridge.dispatch('session.send', { text: 'continue', requestId }, connection()), { requestId });
  assert.equal(calls.find((call) => call.endpoint === 'session/prompt').args[0].requestId, requestId);
  const legacy = await bridge.dispatch('session.send', { text: 'continue' }, connection());
  assert.match(legacy.requestId, /^[a-f0-9-]{36}$/i);
  const before = calls.length;
  for (const invalid of ['', 1, 'invalid', `${requestId}\n`]) {
    await assert.rejects(bridge.dispatch('session.send', { text: 'continue', requestId: invalid }, connection()), { code: 'BAD_REQUEST' });
  }
  assert.equal(calls.length, before);
});

// Owner, 2026-11-28: a message from the phone to a conversation held open for a background command waited in the queue for good, while his Desktop (steer) went in at once.
test('a message from the phone is queued or steered the way DSH\'s own composer would send it', async () => {
  const modes = async (options?: object) => {
    const { bridge, calls } = commandHarness({}, options);
    await bridge.dispatch('session.send', { text: 'now', id: 'held' }, connection());
    await bridge.dispatch('session.send', { text: 'later', id: 'idle' }, connection());
    return calls.filter(({ endpoint }) => endpoint === 'session/prompt').map(({ args }) => `${args[0].sessionId}:${args[0].mode}`);
  };
  assert.deepEqual(await modes(), ['held:queue', 'idle:queue'], 'without a rule the phone queues, as it always did');
  assert.deepEqual(await modes({ submission: { modeOf: (id: string) => (id === 'held' ? 'steer' : 'queue') } }), ['held:steer', 'idle:queue']);
  assert.deepEqual(await modes({ submission: { modeOf: () => { throw new Error('settings are not readable'); } } }), ['held:queue', 'idle:queue']);
  assert.deepEqual(await modes({ submission: { modeOf: () => 'anything else' } }), ['held:queue', 'idle:queue']);
});

test('native sends restore an archived session before intake and fail without submitting when restore fails', async () => {
  let archived = true;
  const restore = Promise.withResolvers<void>();
  const restoring = Promise.withResolvers<void>();
  const admitted: unknown[] = [];
  const { bridge, calls } = commandHarness({
    'workspace/unarchiveSession': async ({ sessionId }) => {
      assert.equal(sessionId, 'session-1');
      restoring.resolve();
      await restore.promise;
      archived = false;
    },
    'session/prompt': (request) => {
      // DSH's archive gate otherwise consumes the inbox item without a user/message.
      if (!archived) admitted.push(request);
      return {};
    },
  });
  const requestId = '37bd2a22-c518-4c8f-b7af-35cf42440998';
  const sending = bridge.dispatch('session.send', { text: 'follow-up', requestId }, connection());
  await restoring.promise;
  assert.equal(calls.some(({ endpoint }) => endpoint === 'session/prompt'), false);
  restore.resolve();
  assert.deepEqual(await sending, { requestId });
  assert.deepEqual(admitted, [{
    requestId, sessionId: 'session-1', mode: 'queue', content: [{ type: 'text', text: 'follow-up' }],
  }]);
  assert.deepEqual(calls.map(({ endpoint }) => endpoint), ['workspace/unarchiveSession', 'session/prompt']);
  const attachmentRequestId = 'f63f532c-a8b8-4b59-af17-931e3b27e0b5';
  await bridge.dispatch('session.send', {
    requestId: attachmentRequestId, attachments: [{ receiptId: 'staged-video' }],
  }, connection());
  assert.deepEqual(admitted[1], {
    requestId: attachmentRequestId, sessionId: 'session-1', mode: 'queue',
    content: [{ type: 'file', receiptId: 'staged-video' }],
  }, 'Restoring an already open conversation preserves attachment-only intake.');

  const failed = commandHarness({
    'workspace/unarchiveSession': () => { throw new Error('Restore failed'); },
  });
  await assert.rejects(
    failed.bridge.dispatch('session.send', { text: 'keep this draft', requestId }, connection()),
    { code: 'UPSTREAM_UNAVAILABLE' },
  );
  assert.equal(failed.calls.some(({ endpoint }) => endpoint === 'session/prompt'), false);
});

// Owner, 2026-11-17: nine pictures, whatever their size (the 3, 10 MB each and 20 MB in all that stood here were never asked for).
test('a message from the phone may carry nine pictures of any size, and a tenth is refused', async () => {
  const admitted: any[] = [];
  const { bridge } = commandHarness({ 'session/prompt': (request) => { admitted.push(request); return {}; } });
  const big = Buffer.alloc(11 * 1024 * 1024, 7).toString('base64'); // over what used to be the limit of one picture, and nine of them over the one of all
  const picture = (data: string) => ({ dataBase64: data, mimeType: 'image/jpeg', name: 'photo.jpg' });
  await bridge.dispatch('session.send', { text: 'look', requestId: crypto.randomUUID(), attachments: Array.from({ length: 9 }, () => picture(big)) }, connection());
  assert.equal(admitted[0].content.filter((part: any) => part.type === 'image').length, 9);
  await assert.rejects(
    bridge.dispatch('session.send', { text: 'look', requestId: crypto.randomUUID(), attachments: Array.from({ length: 10 }, () => picture('QQ==')) }, connection()),
    { code: 'INVALID_ATTACHMENT' },
  );
});

function surface(type, seq, time, data, extra = {}) {
  return { type: 'event', event: { type, seq, time, surfaceOp: 'append', data, ...extra } };
}

function attachmentConnection() {
  return {
    closed: false,
    watchGeneration: 1,
    cancel: async () => {},
    setWatch(cancel, generation) {
      this.cancel = cancel;
      return generation === this.watchGeneration;
    },
    async stopWatch() {
      this.watchGeneration += 1;
      await this.cancel();
    },
    sendEvent() {},
  };
}

test('a conversation anchor survives a tool-heavy tail and tool descriptions travel without payloads', async () => {
  const args = { description: 'Check the build result', command: 'printf mock-command', timeout: 1000 };
  const result = { output: `\u001b[32m${'x'.repeat(8_000)}tail\u001b[0m`, exitCode: 0, durationMs: 321 };
  const user = surface('user/message', 1, 100, { id: 'prompt', source: { kind: 'user' }, content: [{ type: 'text', text: 'Latest prompt' }] });
  const records = [
    user,
    surface('assistant/message', 11, 110, { turn: 2, message: { id: 'step', content: [
      { type: 'tool-call', id: 'shell', name: 'shell', arguments: args },
      { type: 'tool-call', id: 'edit', name: 'edit', arguments: { file_path: '/work/report.md', old_string: 'before', new_string: 'after' } },
      { type: 'tool-call', id: 'search', name: 'web_search', arguments: { query: 'build performance' } },
    ] } }),
    surface('tool/call', 12, 120, { turn: 2, callId: 'shell', name: 'shell', arguments: args }),
    surface('tool/result', 13, 130, { turn: 2, message: { source: { callId: 'shell' }, content: [{ type: 'text', text: JSON.stringify(result) }] },
      meta: { rawHostMetadata: 'internal' } }),
    surface('workspace/changes', 14, 140, { turn: 2 }),
  ];
  const { bridge, calls } = makeHarness({
    snapshot: { type: 'snapshot', cursor: 14, records: records.slice(1), hasMore: true, projections: { values: {} } },
    responses: { 'session/events': ({ beforeSeq, throughSeq }) => ({
      records: records.filter(({ event }) => event.seq < beforeSeq && event.seq <= throughSeq), hasMore: false,
    }) },
    conversationReads: { changeCounts: () => ({ total: 1, added: 2, deleted: 1 }) },
  });
  const phone = { ...attachmentConnection(), client: { capabilities: ['conversation.sync'] } };
  const oldPhone = attachmentConnection();
  const watch = { id: 'session-1', transcript: true, watchId: 'd0d2260c-931c-4d94-ad52-cfde9fbc0001' };
  try {
    const initial = await bridge.dispatch('session.watch', { ...watch, anchor: 1 }, phone, { watchGeneration: 1 });
    assert.ok(initial.conversationCursor);
    assert.equal(initial.transcript.beforeSeq, 11, 'a separately anchored message does not move the older-page boundary');
    assert.deepEqual(initial.transcript.entries.map((entry) => entry.id), ['prompt', 'step']);
    assert.deepEqual(initial.transcript.entries[1].calls.map(({ name, detail }) => ({ name, detail })), [
      { name: 'shell', detail: args.description },
      { name: 'edit', detail: '/work/report.md' },
      { name: 'web_search', detail: 'build performance' },
    ]);
    assert.ok(initial.transcript.entries[1].calls.every((call) => !Object.hasOwn(call, 'time')));
    assert.equal(initial.transcript.turns[0].changesSummary.total, 1);
    assert.equal(JSON.stringify(initial).includes(args.command), false);
    assert.equal(JSON.stringify(initial).includes('x'.repeat(100)), false);
    assert.equal(JSON.stringify(initial).includes('rawHostMetadata'), false);
    assert.equal(calls.filter(({ endpoint }) => endpoint === 'session/events').length, 1, 'only the out-of-window anchor was read');
    const older = await bridge.dispatch('session.page', { id: watch.id, beforeSeq: 14, throughSeq: 14 }, phone);
    assert.equal(older.transcript.entries[1].calls[0].detail, args.description);
    assert.equal(JSON.stringify(older).includes(args.command), false);

    const coordinates = { id: watch.id, callId: 'shell', seq: 12, resultSeq: 13 };
    const tool = await bridge.dispatch('session.tool', coordinates, phone);
    assert.equal(tool.input.text, args.command);
    assert.equal(tool.output.text, 'x'.repeat(8_000));
    assert.equal(tool.metadata, undefined);
    const more = await bridge.dispatch('session.tool', { ...coordinates, outputOffset: tool.output.nextOffset }, phone);
    assert.equal(more.input.text, '');
    assert.equal(more.output.text, 'tail');

    const legacy = await bridge.dispatch('session.watch', watch, oldPhone, { watchGeneration: 1 });
    assert.equal(legacy.conversationCursor, undefined);
    const legacyTool = await bridge.dispatch('session.tool', coordinates, oldPhone);
    assert.ok(legacyTool.metadata.text.includes('rawHostMetadata'));
    assert.ok(legacyTool.output.text.includes('exitCode'));
  } finally {
    await Promise.all([phone.stopWatch(), oldPhone.stopWatch()]);
  }
});

test('compact tool history keeps reply text and summaries, then reads tool details only when opened', async () => {
  const records = [];
  const callIDs = [];
  for (let index = 0; index < 12; index++) {
    const callId = `call-${index}`;
    callIDs.push(callId);
    const seq = index * 3 + 1;
    const args = {
      description: `Check item ${index}`,
      command: `private-command-${index}`,
    };
    records.push(surface('assistant/message', seq, seq, { turn: 1, step: index + 1, message: {
      id: `message-${index}`,
      content: [
        { type: 'text', text: `Visible reply ${index}` },
        { type: 'tool-call', id: callId, name: 'shell', arguments: args },
        { type: 'tool-result', id: callId, text: `embedded-result-${index}-${'x'.repeat(4096)}` },
      ],
    } }));
    records.push(surface('tool/call', seq + 1, seq + 1, {
      turn: 1, step: index + 1, callId, name: 'shell', arguments: args,
    }));
    records.push(surface('tool/result', seq + 2, seq + 2, {
      turn: 1, step: index + 1,
      message: { toolCallId: callId, content: [{ type: 'text', text: JSON.stringify({ output: `opened-result-${index}` }) }] },
    }));
  }
  const cursor = records.at(-1).event.seq;
  const { bridge } = makeHarness({
    snapshot: { type: 'snapshot', cursor, records, projections: { values: {} } },
    responses: {
      'session/events': ({ beforeSeq, throughSeq }) => ({
        records: records.filter(({ event }) => event.seq < beforeSeq && event.seq <= throughSeq),
      }),
    },
  });
  const open = async (capabilities) => {
    const connection = attachmentConnection();
    connection.client = { capabilities };
    const detail = await bridge.dispatch('session.watch', {
      id: 'session-1', transcript: true, watchId: crypto.randomUUID(),
    }, connection, { watchGeneration: connection.watchGeneration });
    return { connection, detail };
  };
  const old = await open(['conversation.sync']);
  const compact = await open(['conversation.sync', 'conversation.tools.compact']);
  try {
    const oldTranscript = old.detail.transcript;
    const transcript = compact.detail.transcript;
    assert.equal(oldTranscript.entries[0].text.includes('embedded-result-0'), true,
      'an already shipped sync client keeps its existing transcript content');
    assert.equal(transcript.entries[0].text, 'Visible reply 0');
    assert.equal(transcript.entries[0].calls[0].detail, 'Check item 0');
    assert.equal(transcript.entries[0].calls[0].seq, 2);
    assert.equal(Object.hasOwn(transcript.entries[0].calls[0], 'resultSeq'), false);
    assert.equal(transcript.tools, undefined);
    assert.equal(JSON.stringify(transcript).includes('private-command-0'), false);
    assert.equal(JSON.stringify(transcript).includes('embedded-result-0'), false);
    assert.ok(Buffer.byteLength(JSON.stringify(transcript)) < Buffer.byteLength(JSON.stringify(oldTranscript)) - 40_000,
      'the repeated result text and tool reference index dominate this sample');

    const opened = await bridge.dispatch('session.tool', {
      id: 'session-1', callId: callIDs[0], seq: 2,
    }, compact.connection);
    assert.equal(opened.input.text, 'private-command-0');
    assert.equal(opened.output.text, '{"output":"opened-result-0"}');
    assert.equal(JSON.stringify(opened.output).includes('x'.repeat(200)), false,
      'opening details reads only the requested tool result, never adjacent history events');
  } finally {
    await Promise.all([old.connection.stopWatch(), compact.connection.stopWatch()]);
  }
});

test('compact history carries the tool result position without scanning earlier session pages', async () => {
  const records = [
    surface('assistant/message', 1, 1, { turn: 1, step: 1, message: { id: 'message', content: [
      { type: 'text', text: 'Visible reply' },
      { type: 'tool-call', id: 'old-call', name: 'shell', arguments: { description: 'Check old output' } },
    ] } }),
    surface('tool/call', 2, 2, { turn: 1, step: 1, callId: 'old-call', name: 'shell', arguments: { description: 'Check old output' } }),
    surface('tool/result', 3, 3, { turn: 1, step: 1, message: { toolCallId: 'old-call', content: [{ type: 'text', text: 'old result' }] } }),
    ...Array.from({ length: 300 }, (_, index) => eventMessage(`message-${index}`, index + 4, `reply-${index}`)),
  ];
  const cursor = records.at(-1).event.seq;
  const { bridge, calls } = makeHarness({
    snapshot: { type: 'snapshot', cursor, records: records.slice(-40), hasMore: true, projections: { values: {} } },
    responses: {
      'session/events': ({ beforeSeq, throughSeq, maxMessages }) => {
        const matching = records.filter(({ event }) => event.seq < beforeSeq && event.seq <= throughSeq);
        return { records: matching.slice(-maxMessages), hasMore: matching.length > maxMessages };
      },
    },
  });
  const connection = attachmentConnection();
  connection.client = { capabilities: ['conversation.sync', 'conversation.tools.compact'] };
  try {
    await bridge.dispatch('session.watch', {
      id: 'session-1', transcript: true, watchId: crypto.randomUUID(),
    }, connection, { watchGeneration: connection.watchGeneration });
    const beforeHistory = calls.filter(({ endpoint }) => endpoint === 'session/events').length;
    const history = await bridge.dispatch('session.page', {
      id: 'session-1', beforeSeq: 4, throughSeq: cursor,
    }, connection);
    const historyReads = calls.filter(({ endpoint }) => endpoint === 'session/events').length - beforeHistory;
    const call = history.transcript.entries[0].calls[0];
    assert.equal(call.id, 'old-call');
    assert.equal(call.resultSeq, 3);
    assert.equal(historyReads, 1);

    const beforeDetail = calls.filter(({ endpoint }) => endpoint === 'session/events').length;
    const detail = await bridge.dispatch('session.tool', {
      id: 'session-1', callId: call.id, seq: call.seq, resultSeq: call.resultSeq,
    }, connection);
    const detailReads = calls.filter(({ endpoint }) => endpoint === 'session/events').length - beforeDetail;

    assert.equal(detail.output.text, 'old result');
    assert.equal(detailReads, 2, 'the call and result are read directly, without scanning unrelated pages');
  } finally {
    await connection.stopWatch();
  }
});

test('compact resume sends result status for a cached tool outside the current transcript window', async () => {
  const records = [
    ...Array.from({ length: 39 }, (_, index) => eventMessage(`recent-${index}`, index + 961, `reply-${index}`)),
    surface('tool/result', 1000, 1000, {
      message: { source: { callId: 'cached-call' }, isError: true, content: [{ type: 'text', text: 'failed' }] },
    }),
  ];
  const { bridge } = makeHarness({
    snapshot: { type: 'snapshot', cursor: 1000, records, projections: { values: {} } },
  });
  const connection = attachmentConnection();
  connection.client = { capabilities: ['conversation.sync', 'conversation.tools.compact'] };
  try {
    const detail = await bridge.dispatch('session.watch', {
      id: 'session-1', transcript: true, watchId: crypto.randomUUID(), since: 990,
    }, connection, { watchGeneration: connection.watchGeneration });

    assert.equal(detail.transcript.entries.some((entry) => entry.calls?.some((call) => call.id === 'cached-call')), false);
    assert.deepEqual(detail.transcript.tools['cached-call'], { resultSeq: 1000, status: 'error' });
  } finally {
    await connection.stopWatch();
  }
});

test('compact live tool calls publish only the one-line summary', async () => {
  const snapshot = {
    type: 'snapshot', cursor: 0, records: [], projections: { values: {} },
    assistantStream: {
      revision: 0,
      activeAttempt: {
        attemptId: 'tool-attempt', nextIndex: 2,
        stream: [
          { index: 0, chunk: { type: 'block-start', index: 0, blockType: 'tool-call' } },
          { index: 1, chunk: { type: 'block-end', index: 0, block: {
            type: 'tool-call', id: 'live-call', name: 'shell',
            arguments: { description: 'Check the live result', command: `private-command-${'x'.repeat(2_000)}` },
          } } },
        ],
      },
    },
  };
  const { bridge } = makeHarness({ snapshot });
  const detail = await bridge.dispatch('session.open', { id: 'session-1', transcript: true }, {
    client: { capabilities: ['conversation.sync', 'conversation.tools.compact'] },
  });
  assert.deepEqual(detail.transcript.live.calls[0], {
    id: 'live-call', name: 'shell', activity: 'tools', detail: 'Check the live result',
  });
  assert.equal(JSON.stringify(detail.transcript).includes('private-command-'), false);
});

test('compact thinking sends a short row summary and pages the full text only when expanded', async () => {
  const reasoning = `${'reasoning detail '.repeat(600)}end`;
  const liveReasoning = `**正在思考** ${'live detail '.repeat(100)}`;
  const record = surface('assistant/message', 1, 100, { turn: 1, step: 1, message: {
    id: 'assistant-1', content: [{ type: 'reasoning', text: reasoning }, { type: 'text', text: 'Answer' }],
  } });
  const { bridge } = makeHarness({
    snapshot: {
      type: 'snapshot', cursor: 1, records: [record], projections: { values: {} },
      assistantStream: { revision: 1, activeAttempt: {
        attemptId: 'live-reasoning', nextIndex: 2, stream: [
          { index: 0, chunk: { type: 'block-start', index: 0, blockType: 'reasoning' } },
          { index: 1, chunk: { type: 'block-end', index: 0, block: { type: 'reasoning', text: liveReasoning } } },
        ],
      } },
    },
    responses: { 'session/events': ({ beforeSeq, throughSeq }) => ({
      records: [record].filter(({ event }) => event.seq < beforeSeq && event.seq <= throughSeq),
    }) },
  });
  const open = async (capabilities) => {
    const connection = attachmentConnection();
    connection.client = { capabilities };
    const detail = await bridge.dispatch('session.watch', {
      id: 'session-1', transcript: true, watchId: crypto.randomUUID(),
    }, connection, { watchGeneration: connection.watchGeneration });
    return { connection, detail };
  };
  const compact = await open(['conversation.sync', 'conversation.thinking.lazy']);
  const legacy = await open(['conversation.sync']);
  try {
    const entry = compact.detail.transcript.entries[0];
    assert.equal(entry.reasoning.length <= 160, true);
    assert.equal(entry.reasoningMore, true);
    assert.equal(entry.reasoningSeq, 1);
    assert.equal(JSON.stringify(compact.detail).includes(reasoning), false);
    assert.equal(compact.detail.transcript.live.reasoning.length <= 160, true);
    assert.equal(JSON.stringify(compact.detail).includes(liveReasoning), false);
    assert.equal(legacy.detail.transcript.entries[0].reasoning, reasoning,
      'clients without the opt-in keep the existing full reasoning shape');

    const first = await bridge.dispatch('session.thinking', { id: 'session-1', seq: 1 }, compact.connection);
    const second = await bridge.dispatch('session.thinking', {
      id: 'session-1', seq: 1, offset: first.nextOffset,
    }, compact.connection);
    assert.equal(first.text + second.text, reasoning);
    const livePage = await bridge.dispatch('session.thinking', {
      id: 'session-1', liveId: 'live-reasoning',
    }, compact.connection);
    assert.equal(livePage.text, liveReasoning);
    assert.equal(livePage.nextOffset, liveReasoning.length, 'a live read can ask for bytes added after this page');
    await assert.rejects(bridge.dispatch('session.thinking', { id: 'session-1', seq: 1 }, legacy.connection),
      { code: 'UNSUPPORTED' });
  } finally {
    await Promise.all([compact.connection.stopWatch(), legacy.connection.stopWatch()]);
  }
});

test('assistant video links preview and stream only from the exact watched reply', async (t) => {
  const cwd = await mkdtemp(join(tmpdir(), 'dudu-video-reply-'));
  t.after(() => rm(cwd, { recursive: true, force: true }));
  const name = 'recording (1).mov';
  const bytes = Buffer.from('original video bytes');
  const file = join(cwd, name);
  await writeFile(file, bytes);
  const text = `Here is the recording.\n\n[Original](<${pathToFileURL(file).href}>)\n\n[Online](https://example.test/other.mp4)`;
  const records = [
    eventMessage('reply', 1, text),
    surface('user/message', 2, 1001, { id: 'user', source: { kind: 'user' }, content: [{ type: 'text', text }] }),
  ];
  const { bridge } = makeHarness({
    rows: [{ sessionId: 'session-1', cwd, title: 'Video', status: 'idle' }],
    snapshot: { type: 'snapshot', cursor: 2, records, projections: { values: {} } },
    responses: { 'session/events': { records } },
  });
  const params = { id: 'session-1', transcript: true };
  const baseline = await bridge.dispatch('session.open', params, {});
  assert.equal(baseline.transcript.entries[0].videoMarkdown, undefined);
  const connection = { ...attachmentConnection(), client: { capabilities: ['conversation.video-links'] } };
  t.after(() => connection.cancel());
  const detail = await bridge.dispatch('session.watch', params, connection, { watchGeneration: 1 });
  const reply = detail.transcript.entries[0];
  assert.equal(reply.text, text);
  const marker = reply.videoMarkdown.match(/!\[recording \(1\)\.mov\]\(dudu-video:\/([a-f0-9]{64})\/recording%20%281%29\.mov\)/u);
  assert.ok(marker);
  assert.ok(reply.videoMarkdown.includes('[Online](https://example.test/other.mp4)'));
  const selector = { id: 'session-1', seq: 1, source: marker[1] };
  const stream = await bridge.openVideo(selector, connection);
  const chunks = [];
  for await (const chunk of stream.data) chunks.push(chunk);
  assert.equal(stream.mediaType, 'video/quicktime');
  assert.equal(stream.bytes, bytes.length);
  assert.deepEqual(Buffer.concat(chunks), bytes);
  await assert.rejects(bridge.prepareVideo(selector, connection), { code: 'UNSUPPORTED' });
  connection.client.capabilities.push('conversation.video-stream');
  const playback = await bridge.prepareVideo(selector, connection);
  const range = [];
  for await (const chunk of playback.source.read(2, 6)) range.push(chunk);
  assert.deepEqual(Buffer.concat(range), bytes.subarray(2, 7));
  await assert.rejects(bridge.prepareVideo({ ...selector, seq: 2 }, connection), { code: 'NOT_FOUND' });
  await assert.rejects(bridge.openVideo({ ...selector, seq: 2 }, connection), { code: 'NOT_FOUND' });
  await assert.rejects(bridge.openVideo({ ...selector, source: 'f'.repeat(64) }, connection), { code: 'NOT_FOUND' });
  await assert.rejects(bridge.openVideo({ ...selector, path: file }, connection), { code: 'BAD_REQUEST' });
  connection.watchGeneration++;
  assert.throws(playback.assertCurrent, { code: 'NOT_FOUND' });
});

test('an agent switch is drawn above the message that carried it, for an app that asks (conversation.handoff), and drawn again when it is recorded', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const store = createContextHandoffStore();
  const records = [
    surface('user/message', 1, 1001, { id: 'm1', source: { kind: 'user', rpcId: 'rpc-1' }, content: [{ type: 'text', text: '更新到我的 iphone 上' }] }),
  ];
  const { bridge } = makeHarness({
    snapshot: { type: 'snapshot', cursor: 1, records, projections: { values: {} } }, handoffs: store,
  });
  const record = { id: 'h', sessionId: 'session-1', rpcIds: ['rpc-1'], from: { route: 'codex', model: 'm' }, to: { route: 'deepseek', model: 'n' }, delivery: { status: 'native' } };
  store.save(record);
  const params = { id: 'session-1', transcript: true };
  assert.equal((await bridge.dispatch('session.open', params, {})).transcript.entries[0].handoff, undefined, 'a phone that did not ask is answered as before');

  const connection = { ...attachmentConnection(), client: { capabilities: ['conversation.handoff'] } };
  const sent: any[] = [];
  connection.sendEvent = (topic, payload) => sent.push({ topic, payload });
  t.after(() => connection.cancel());
  const detail = await bridge.dispatch('session.watch', params, connection, { watchGeneration: 1 });
  assert.deepEqual(detail.transcript.entries[0].handoff, { from: { agent: 'codex', name: 'ChatGPT' }, to: { agent: 'deepseek', name: 'DeepSeek' } });

  // Recorded a moment after its message: the watched phone gets the conversation again.
  store.save({ ...record, id: 'h2', rpcIds: ['rpc-1'], from: { route: 'claude' }, to: { route: 'codex' } });
  t.mock.timers.tick(150);
  const again = sent.filter((event) => event.topic === 'session.snapshot').at(-1);
  assert.deepEqual(again?.payload.transcript.entries[0].handoff, { from: { agent: 'claude', name: 'Claude' }, to: { agent: 'codex', name: 'ChatGPT' } });
});

test('待交接 goes to a watched phone that asks (conversation.handoff.pending) while another agent is chosen, and goes away when the message carries it', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const store = createContextHandoffStore();
  let pending: any = { from: { route: 'antigravity', provider: 'antigravity', model: 'g' }, to: { route: 'deepseek', provider: 'deepseek', model: 'd' } };
  const { bridge } = makeHarness({
    snapshot: { type: 'snapshot', cursor: 0, records: [], projections: { values: {} } }, handoffs: store, pendingHandoff: async () => pending,
  });
  const params = { id: 'session-1', transcript: true };
  const settle = async () => { for (let i = 0; i < 5; i++) await Promise.resolve(); t.mock.timers.tick(150); for (let i = 0; i < 5; i++) await Promise.resolve(); };

  const older = { ...attachmentConnection(), client: { capabilities: ['conversation.handoff'] } };
  const olderSent: any[] = [];
  older.sendEvent = (topic, payload) => olderSent.push({ topic, payload });
  t.after(() => older.cancel());
  await bridge.dispatch('session.watch', params, older, { watchGeneration: 1 });
  await settle();
  assert.equal(olderSent.some((event) => 'handoffPending' in event.payload), false, 'an app that did not ask is answered as before');

  const connection = { ...attachmentConnection(), client: { capabilities: ['conversation.handoff', 'conversation.handoff.pending'] } };
  const sent: any[] = [];
  connection.sendEvent = (topic, payload) => sent.push({ topic, payload });
  t.after(() => connection.cancel());
  await bridge.dispatch('session.watch', params, connection, { watchGeneration: 1 });
  await settle();
  assert.deepEqual(sent.filter((event) => event.topic === 'session.snapshot').at(-1)?.payload.handoffPending,
    { from: { agent: 'antigravity', name: 'Antigravity' }, to: { agent: 'deepseek', name: 'DeepSeek' } });

  // The message carried it: the record is saved, the pending one is gone, and the phone is told.
  pending = null;
  store.save({ id: 'h', sessionId: 'session-1', rpcIds: ['rpc-1'], from: { route: 'antigravity' }, to: { route: 'deepseek' }, delivery: { status: 'native' } });
  await settle();
  await settle();
  assert.equal('handoffPending' in sent.filter((event) => event.topic === 'session.snapshot').at(-1)!.payload, false);
});

test('a conversation opens from its own stream while DSH is slow to list it, and one DSH does not have is NOT_FOUND without asking the list', async () => {
  // 2026-12-14 on the owner's phone: a conversation made 20 minutes before was not in the list the bridge held, DSH did not list it again in time, and the phone was told it did not exist.
  let listCalls = 0;
  let listing: 'answer' | 'hang' = 'answer';
  const rows = [{ sessionId: 'session-1', title: 'Current session', status: 'idle', updatedAt: 1 }];
  const snapshot = { type: 'snapshot', cursor: 1, records: [surface('user/message', 1, 1001, { id: 'm1', source: { kind: 'user', rpcId: 'rpc-1' }, content: [{ type: 'text', text: '你好' }] })], projections: { values: { title: '刚建的会话' } } };
  const { bridge } = makeHarness({
    responses: { 'session/list': () => {
      listCalls += 1;
      return listing === 'hang' ? new Promise(() => {}) : { items: rows };
    } },
    streams: { 'session/follow': (params: any) => {
      if (params.address.sessionId === 'session-gone') throw Object.assign(new Error('session "session-gone" not found'), { code: 'session/not-found' });
      if (params.address.sessionId === 'session-busy') throw new Error('DSH did not answer');
      return iterable([snapshot], 0, true);
    } },
  });
  await bridge.dispatch('session.list', {}, {});
  assert.equal(listCalls, 1, 'the list the bridge holds has session-1 only');

  listing = 'hang';
  const connection = { ...attachmentConnection(), client: { capabilities: [] } };
  const opened = await bridge.dispatch('session.watch', { id: 'session-new', transcript: true }, connection, { watchGeneration: 1 });
  assert.equal(opened.session.title, '刚建的会话');
  assert.equal(opened.transcript.entries[0].text, '你好');
  connection.cancel();

  await assert.rejects(bridge.dispatch('session.open', { id: 'session-gone', transcript: true }, {}), { code: 'NOT_FOUND' });
  await assert.rejects(bridge.dispatch('session.open', { id: 'session-busy', transcript: true }, {}), { code: 'UPSTREAM_UNAVAILABLE' });
});

test('blocking harness questions publish to the watched phone and answers return to the exact live request without a timed projection', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  let request;
  const questions = createNativeQuestions({ events: { on(_event, listener) { request = listener; return () => {}; } } });
  const { bridge, calls } = makeHarness({
    snapshot: { type: 'snapshot', cursor: 0, records: [], projections: { values: {} } },
    questionBridge: questions,
  });
  const connection = attachmentConnection();
  const events = [];
  connection.sendEvent = (topic, payload) => events.push({ topic, payload });
  const lifetime = new AbortController();
  t.after(async () => { lifetime.abort(); await connection.stopWatch(); questions.close(); });
  const watchId = 'b47cfb71-423d-4680-9d75-1dc8d8bf1449';
  const initial = await bridge.dispatch('session.watch', { id: 'session-1', watchId, transcript: true }, connection, { watchGeneration: 1 });
  assert.deepEqual(initial.questions, []);
  const pending = request({
    agent: { session: { id: 'session-1' } }, signal: lifetime.signal,
    wait: { callId: 'native-host-question' },
    questions: [{ id: 'choice', question: 'Continue?', options: [{ label: 'Yes' }] }],
  }, () => Promise.reject(Object.assign(new Error('no desktop'), { code: 'NO_PROVIDER' })));
  await new Promise((resolve) => setImmediate(resolve));
  t.mock.timers.tick(100);
  assert.deepEqual(events[0].payload.questions, [{
    id: 'native-host-question', sessionId: 'session-1', state: 'open',
    questions: [{ id: 'choice', question: 'Continue?', multiSelect: false, options: [{ label: 'Yes' }] }],
  }]);
  await assert.rejects(bridge.dispatch('question.answer', { id: 'session-2', callId: 'native-host-question', answers: [] }, connection), { code: 'NOT_FOUND' });
  const answers = [{ id: 'choice', selected: ['Yes'] }];
  assert.equal(await bridge.dispatch('question.answer', { id: 'session-1', callId: 'native-host-question', answers }, connection), true);
  assert.deepEqual(await pending, { answers });
  t.mock.timers.tick(100);
  assert.deepEqual(events.at(-1).payload.questions, []);
  assert.equal(calls.some((call) => call.endpoint === 'userQuestions/answer'), false, 'blocking answers do not become unrelated steered messages');
  await assert.rejects(bridge.dispatch('question.answer', { id: 'session-1', callId: 'native-host-question', answers }, connection), { code: 'STALE_APPROVAL' });
});

test('native plan review settles DSH’s blocking request without a question projection', async (t) => {
  for (const decision of ['deny', 'allow']) {
    await t.test(decision, async (t) => {
      let request;
      const questionBridge = createNativeQuestions({ events: { on(_event, listener) { request = listener; return () => {}; } } });
      const { bridge, calls } = makeHarness({
        snapshot: { type: 'snapshot', cursor: 0, records: [], projections: { values: {} } },
        questionBridge,
      });
      const connection = attachmentConnection();
      const turn = new AbortController();
      t.after(async () => { turn.abort(); await connection.stopWatch(); questionBridge.close(); });
      const pending = request({
        agent: { session: { id: 'session-1' } }, signal: turn.signal,
        questions: [{
          id: 'plan-review', question: 'Approve this plan and leave plan mode?', detail: '# Plan',
          options: [{ label: 'Approve' }, { label: 'Keep planning' }],
          intent: { kind: 'plan-review', approve: 'Approve' },
        }],
      }, () => new Promise(() => {}));
      pending.catch(() => {});
      const detail = await bridge.dispatch('session.watch', { id: 'session-1', transcript: true }, connection, { watchGeneration: 1 });
      assert.equal(detail.approvals.length, 1);
      const { id, sessionId } = detail.approvals[0];
      await assert.rejects(bridge.dispatch('approval.respond', { id, sessionId, decision }, {}), { code: 'NOT_FOUND' });
      assert.equal(await bridge.dispatch('approval.respond', { id, sessionId, decision }, connection), true);
      if (decision === 'deny') {
        await assert.rejects(pending, { name: 'UserQuestionError', code: 'ASK_CANCELLED' });
      } else {
        assert.deepEqual(await pending, { answers: [{ id: 'plan-review', selected: ['Approve'] }] });
      }
      assert.equal(turn.signal.aborted, false);
      await assert.rejects(bridge.dispatch('approval.respond', { id, sessionId, decision }, connection), { code: 'STALE_APPROVAL' });
      assert.equal(calls.some(({ endpoint }) => endpoint === 'userQuestions/answer'), false);
    });
  }
});

test('projected plan reviews keep their upstream answer contract', async () => {
  const { bridge, calls } = makeHarness({ projections: { userQuestions: { active: [{
    callId: 'plan', questions: [{ id: 'review', question: 'Proceed?', options: [{ label: 'Yes' }],
      intent: { kind: 'plan-review', approve: 'Yes' } }],
  }] } } });
  for (const [decision, selected] of [['allow', ['Yes']], ['deny', []]]) {
    assert.equal(await bridge.dispatch('approval.respond', { sessionId: 'session-1', id: 'plan', decision }, {}), true);
    assert.deepEqual(calls.at(-1)?.args, ['session-1', 'plan', { answers: [{ id: 'review', selected }] }]);
  }
});

test('native child history keeps its canonical parent address through watch and pagination', async () => {
  const followRequests = [];
  const childValues = {
    subagent: { mode: 'one-shot' }, modelSelection: { next: { provider: 'claude', model: 'sonnet' } },
    agentTeam: { enabled: true, tasks: [] },
    subagentCatalog: [{ id: 'grandchild', label: 'Nested research', name: 'researcher', mode: 'one-shot' }],
  };
  const snapshot = { type: 'snapshot', cursor: 2, hasMore: true, records: [eventMessage('child-message', 2, 'child reply')], projections: { values: childValues } };
  const { bridge, calls } = makeHarness({
    rows: [
      { sessionId: 'parent', title: 'Parent', updatedAt: 1, running: false },
      { sessionId: 'child', title: 'Child', updatedAt: 2, running: false },
    ],
    responses: {
      'session/projections': ({ sessionId }) => ({ values: sessionId === 'parent'
        ? { subagentCatalog: [{ id: 'child', label: 'Child', mode: 'one-shot' }] } : childValues }),
      'session/state': { running: false },
      'session/events': { records: [eventMessage('older-child-message', 1, 'older reply')], hasMore: false },
    },
    streams: { 'session/follow': (request) => { followRequests.push(request); return iterable([snapshot], 0, true); } },
  });
  const connection = attachmentConnection();
  const descriptor = { parentSessionId: 'parent', mode: 'continuable' };
  try {
    const watched = await bridge.dispatch('session.watch', { id: 'child', subagent: descriptor, transcript: true }, connection, { watchGeneration: 1 });
    assert.deepEqual(watched.session.subagent, { parentSessionId: 'parent', mode: 'one-shot' });
    assert.deepEqual(watched.team, [{ id: 'grandchild', name: 'Nested research', subtitle: '', enabled: true, detail: '' }]);
    const address = { kind: 'subagent', parentSessionId: 'parent', childSessionId: 'child', mode: 'one-shot' };
    assert.deepEqual(followRequests[0].address, address);
    await bridge.dispatch('session.page', { id: 'child', throughSeq: 2, beforeSeq: 2 }, connection);
    assert.deepEqual(calls.find(({ endpoint }) => endpoint === 'session/events')?.args[0].address, address);
    const reopened = await bridge.dispatch('session.open', { id: 'child', subagent: descriptor, transcript: true }, connection);
    assert.deepEqual(reopened.session.subagent, watched.session.subagent);
    assert.deepEqual(followRequests[1].address, address);
    await assert.rejects(bridge.dispatch('session.open', { id: 'child', subagent: { parentSessionId: 'wrong' } }, connection), { code: 'NOT_FOUND' });
  } finally { await connection.stopWatch(); }
});

function controlledStream(frames = []) {
  const buffered = [...frames];
  let pending;
  let ended = false;
  let failure;
  let disposals = 0;
  return {
    [Symbol.asyncIterator]() {
      return {
        next() {
          if (failure) return Promise.reject(failure);
          if (buffered.length) return Promise.resolve({ value: buffered.shift(), done: false });
          if (ended) return Promise.resolve({ done: true });
          return new Promise((resolve, reject) => { pending = { resolve, reject }; });
        },
        async return() { return { done: true }; },
      };
    },
    end() { ended = true; pending?.resolve({ done: true }); },
    fail(error) { failure = error; pending?.reject(error); },
    async dispose() { disposals += 1; this.end(); },
    get disposals() { return disposals; },
  };
}

test('read receipts require the current watch, never acknowledge a preload, and keep the exact delivered stream cut', async () => {
  const message = eventMessage('answer', 4, 'Shown answer');
  const snapshot = {
    type: 'snapshot', cursor: 4, records: [message],
    // A control projection may already know content not present in the follow snapshot.
    projections: { values: { duduSessionActivity: { seq: 9 } } },
    assistantStream: { revision: 0, activeAttempt: {
      attemptId: 'visible-prefix', turn: 2, step: 1, nextIndex: 2,
      stream: [
        { index: 0, chunk: { type: 'block-start', index: 0, blockType: 'text' } },
        { index: 1, chunk: { type: 'text-delta', index: 0, text: 'Part' } },
      ],
    } },
  };
  const acknowledgements: any[] = [];
  const { bridge } = makeHarness({
    snapshot, acknowledgeRead: async (id, position) => {
      acknowledgements.push({ id, position });
      return { sessionState: 'unread' };
    },
  });
  const connection = attachmentConnection();
  const watchId = '11c03864-12f9-4c40-b449-216b922c643a';
  try {
    const preload = await bridge.dispatch('session.open', { id: 'session-1', transcript: true }, {});
    assert.deepEqual(acknowledgements, []);
    assert.deepEqual(preload.readPosition, { seq: 4, stream: { turn: 2, step: 1, digest: contentDigest([{ type: 'text', text: 'Part' }]) } });
    const detail = await bridge.dispatch('session.watch', { id: 'session-1', watchId, transcript: true }, connection, { watchGeneration: 1 });
    assert.deepEqual(acknowledgements, [], 'watching alone is not reading');
    await assert.rejects(bridge.dispatch('session.read', { id: 'session-1', watchId: 'old', position: detail.readPosition }, connection), { code: 'BAD_REQUEST' });
    await assert.rejects(bridge.dispatch('session.read', { id: 'session-2', watchId, position: detail.readPosition }, connection), { code: 'NOT_FOUND' });
    const read = await bridge.dispatch('session.read', { id: 'session-1', watchId, position: detail.readPosition }, connection);
    assert.deepEqual(read, { sessionState: 'unread' });
    assert.deepEqual(acknowledgements, [{ id: 'session-1', position: detail.readPosition }]);
    await bridge.dispatch('session.unwatch', { watchId }, connection);
    await assert.rejects(bridge.dispatch('session.read', { id: 'session-1', watchId, position: detail.readPosition }, connection), { code: 'NOT_FOUND' });
  } finally { await connection.stopWatch(); }
});

test('ended and failed watch streams notify once, close both streams and release question ownership', async () => {
  for (const source of ['follow', 'control']) {
    for (const outcome of ['end', 'fail']) {
      const follow = controlledStream([{ type: 'snapshot', records: [], projections: { values: {} } }]);
      const control = controlledStream();
      let released = 0;
      const { bridge } = makeHarness({
        streams: { 'session/follow': () => follow, 'session/control': () => control },
        questionBridge: { watch() { return () => { released += 1; }; } },
      });
      const connection = attachmentConnection();
      const events = [];
      connection.sendEvent = (topic, params) => events.push({ topic, params });
      const watchId = 'a2f7f43c-b843-4e16-b82f-bbc2e27d82b0';
      await bridge.dispatch('session.watch', { id: 'session-1', watchId }, connection, { watchGeneration: 1 });
      await new Promise((resolve) => setImmediate(resolve));
      const failing = source === 'follow' ? follow : control;
      if (outcome === 'end') failing.end();
      else failing.fail(new Error('Private upstream detail must not escape'));
      await new Promise((resolve) => setImmediate(resolve));
      assert.deepEqual(events, [{
        topic: 'session.watch.failed',
        params: { id: 'session-1', watchId, code: 'UPSTREAM_UNAVAILABLE', source },
      }]);
      assert.equal(connection.nativeAttachmentState, undefined);
      assert.equal(follow.disposals, 1);
      assert.equal(control.disposals, 1);
      assert.equal(released, 1);
      await connection.cancel();
      assert.equal(released, 1);
    }
  }
});

test('initial watch failures close the acquired stream and never retain attachment authority', async () => {
  for (const mode of ['reject', 'invalid']) {
    const stream = controlledStream(mode === 'invalid' ? [{ type: 'unexpected' }] : []);
    if (mode === 'reject') stream.fail(new Error('private'));
    const { bridge } = makeHarness({ streams: { 'session/follow': () => stream } });
    const connection = attachmentConnection();
    await assert.rejects(bridge.dispatch('session.watch', { id: 'session-1' }, connection, { watchGeneration: 1 }), { code: 'UPSTREAM_UNAVAILABLE' });
    assert.equal(stream.disposals, 1);
    assert.equal(connection.nativeAttachmentState, undefined);
  }
});

test('workspace and catalog failures and missing newly-created sessions cannot return fabricated success', async () => {
  const workspace = makeHarness({ streams: { 'workspace/follow': () => { throw new Error('broken workspace'); } } });
  await assert.rejects(workspace.bridge.dispatch('session.list', {}, {}), { code: 'UPSTREAM_UNAVAILABLE' });
  const catalog = makeHarness({ responses: { 'agentPresets/list': () => { throw new Error('broken presets'); } } });
  await assert.rejects(catalog.bridge.dispatch('catalog.get', {}, {}), { code: 'UPSTREAM_UNAVAILABLE' });
  const created = makeHarness({ responses: { 'session/create': { sessionId: 'missing' } } });
  await assert.rejects(created.bridge.dispatch('session.create', {}, {}), { code: 'UPSTREAM_UNAVAILABLE' });
});

test('file change counts accompany initial and paged transcripts without opening the file browser', async () => {
  const expected = { total: 9, added: 78, deleted: 12 };
  let summary: typeof expected | undefined = expected;
  const records = [
    surface('turn/start', 1, 100, { turn: 1 }),
    surface('workspace/changes', 2, 150, { turn: 1 }),
    surface('turn/end', 3, 200, { turn: 1, reason: { kind: 'completed' } }),
  ];
  const { bridge } = makeHarness({
    snapshot: { type: 'snapshot', records, cursor: 3, projections: { values: {} } },
    responses: { 'session/events': { records: records.slice(0, 2), hasMore: false } },
    conversationReads: {
      changeCounts(sessionId, seq) {
        assert.equal(sessionId, 'session-1');
        assert.equal(seq, 2);
        return summary;
      },
      read() { assert.fail('Transcript counts must not read full comparisons'); },
    },
  });
  const connection = attachmentConnection();
  try {
    const detail = await bridge.dispatch('session.watch', { id: 'session-1', transcript: true }, connection, { watchGeneration: 1 });
    assert.deepEqual(detail.transcript.turns[0].changesSummary, expected);
    const page = await bridge.dispatch('session.page', { id: 'session-1', beforeSeq: 3, throughSeq: 3 }, connection);
    assert.deepEqual(page.transcript.turns[0].changesSummary, expected);
    const opened = await bridge.dispatch('session.open', { id: 'session-1', transcript: true }, connection);
    assert.deepEqual(opened.transcript.turns[0].changesSummary, expected);
    summary = undefined;
    const expired = await bridge.dispatch('session.page', { id: 'session-1', beforeSeq: 3, throughSeq: 3 }, connection);
    assert.equal(expired.transcript.turns[0].changesSeq, 2);
    assert.equal(Object.hasOwn(expired.transcript.turns[0], 'changesSummary'), false);
  } finally { await bridge.closeConnection(connection); }
});

test('paged conversation features use durable event coordinates and never accept phone-supplied file paths', async () => {
  const fileReads = [];
  const records = [
    surface('user/message', 1, 100, { id: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: 'Write a report' }] }),
    surface('turn/start', 2, 110, { turn: 1 }),
    surface('step/start', 3, 120, { turn: 1, step: 1 }),
    surface('assistant/message', 4, 140, { turn: 1, step: 1, message: { id: 'assistant', content: [
      { type: 'tool-call', id: 'write', name: 'write', argsRaw: '{"file_path":"/workspace/report.md","content":"report"}' },
    ] } }),
    surface('tool/call', 5, 150, { turn: 1, step: 1, callId: 'write', name: 'write', arguments: '{"file_path":"/workspace/report.md","content":"report"}' }),
    surface('tool/result', 6, 160, { turn: 1, step: 1, message: { source: { callId: 'write' }, content: [{ type: 'text', text: 'saved' }] } }),
    surface('workspace/changes', 7, 170, { turn: 1 }),
    surface('deliverables/presented', 8, 180, { turn: 1, files: [{ path: '/workspace/report.md', description: 'Report' }] }),
    surface('step/end', 9, 190, { turn: 1, step: 1 }),
    surface('turn/end', 10, 200, { turn: 1, reason: { kind: 'completed' } }),
  ];
  const { bridge, calls } = makeHarness({
    snapshot: { type: 'snapshot', records: records.slice(-3), cursor: 10, hasMore: true, projections: { values: {} } },
    responses: {
      'session/events': (request) => ({
        records: records.filter((item) => item.event.seq <= request.throughSeq && item.event.seq < request.beforeSeq)
          .slice(-request.maxMessages),
        hasMore: request.maxMessages === 1 && request.beforeSeq > 2,
      }),
      'session/fork': { sessionId: 'branch-1' },
    },
    conversationReads: { async read(kind, coordinates) {
      fileReads.push({ kind, coordinates });
      if (kind === 'file') return { dataBase64: 'b2s=', mediaType: 'text/plain' };
      return { files: [], kind: 'text' };
    } },
  });
  const connection = attachmentConnection();
  const detail = await bridge.dispatch('session.watch', { id: 'session-1', transcript: true }, connection, { watchGeneration: 1 });
  assert.equal(detail.transcript.beforeSeq, 8);
  assert.equal(detail.transcript.hasMore, true);
  const older = await bridge.dispatch('session.page', { id: 'session-1', beforeSeq: 8, throughSeq: 10 }, connection);
  assert.equal(older.transcript.beforeSeq, 1);
  assert.equal(older.transcript.hasMore, false);
  assert.equal(older.transcript.tools.write.seq, 5);
  assert.equal(older.transcript.tools.write.resultSeq, 6);
  assert.equal(connection.nativeAttachmentState.state.historyStart, 8);
  const tool = await bridge.dispatch('session.tool', { id: 'session-1', callId: 'write', seq: 5, resultSeq: 6 }, connection);
  assert.equal(tool.output.text, 'saved');
  await bridge.dispatch('session.changes', { id: 'session-1', seq: 7 }, connection);
  await bridge.dispatch('session.diff', { id: 'session-1', seq: 7, index: 0 }, connection);
  const file = await bridge.dispatch('session.file', {
    id: 'session-1', kind: 'produced', seq: 6, callSeq: 5, path: '/etc/passwd',
  }, connection);
  assert.equal(file.name, 'report.md');
  assert.deepEqual(fileReads, [
    { kind: 'summary', coordinates: { sessionId: 'session-1', seq: 7 } },
    { kind: 'diff', coordinates: { sessionId: 'session-1', seq: 7, index: 0 } },
    { kind: 'file', coordinates: { path: '/workspace/report.md' } },
  ]);
  const measured = await bridge.dispatch('session.performance', { id: 'session-1', turn: 1, seq: 10 }, connection);
  assert.equal(measured.stats.steps, 1);
  assert.equal(measured.stats.llmMs, 20);
  assert.equal(measured.stats.toolMs, 10);
  assert.deepEqual(await bridge.dispatch('session.fork', { id: 'session-1', seq: 1 }, connection), { sessionId: 'branch-1' });
  assert.deepEqual(calls.findLast((call) => call.endpoint === 'session/fork').args, [{ sessionId: 'session-1', atSeq: 1 }]);
  for (const [method, params] of [
    ['session.page', { beforeSeq: 12, throughSeq: 10 }],
    ['session.tool', { seq: 5, resultSeq: 6, callId: 'other' }],
    ['session.changes', { seq: 6 }], ['session.fork', { seq: 6 }],
    ['session.file', { seq: 1, kind: 'presented', index: 0 }],
    ['session.performance', { seq: 10, turn: 2 }],
  ]) await assert.rejects(bridge.dispatch(method, { id: 'session-1', ...params }, connection));
  connection.watchGeneration += 1;
  await assert.rejects(bridge.dispatch('session.file', { id: 'session-1', kind: 'presented', seq: 8, index: 0 }, connection), { code: 'NOT_FOUND' });
});

test('a late history or tool reply cannot cross a watch replacement', async () => {
  let finish;
  const record = surface('tool/call', 1, 100, { callId: 'call', name: 'read', arguments: '{}' });
  const { bridge } = makeHarness({
    snapshot: { type: 'snapshot', records: [record], cursor: 1, projections: { values: {} } },
    responses: { 'session/events': () => new Promise((resolve) => { finish = resolve; }) },
  });
  const connection = attachmentConnection();
  await bridge.dispatch('session.watch', { id: 'session-1', transcript: true }, connection, { watchGeneration: 1 });
  const request = bridge.dispatch('session.tool', { id: 'session-1', seq: 1, callId: 'call' }, connection);
  await new Promise((resolve) => setImmediate(resolve));
  connection.watchGeneration += 1;
  finish({ records: [record] });
  await assert.rejects(request, { code: 'NOT_FOUND' });
});

test('conversation videos use exact user-event ownership and reject a changed watch', async (t) => {
  const file = { attachmentId: `sha256:${'a'.repeat(64)}`, name: 'clip.mov', bytes: 3 };
  const dataBase64 = Buffer.from('abc').toString('base64');
  const reads = [];
  let finish;
  let wait = false;
  const payload = { name: file.name, mediaType: 'video/quicktime', dataBase64 };
  const records = [
    surface('user/message', 1, 1000, { id: 'video-user', source: { kind: 'user' }, content: [{ type: 'file', attachment: file }] }),
    surface('user/message', 2, 1001, { id: 'context-file', source: { kind: 'context' }, content: [{ type: 'file', attachment: file }] }),
  ];
  const { bridge } = makeHarness({
    snapshot: { type: 'snapshot', projections: { values: { inbox: { 'next-turn': [
      { id: 'queued-video', source: { kind: 'user' }, content: [{ type: 'file', attachment: file }] },
      { id: 'context-video', source: { kind: 'context' }, content: [{ type: 'file', attachment: file }] },
    ] } } }, records },
    responses: { 'session/events': () => ({ records }) },
    conversationReads: {
      openVideo(coordinates) {
        assert.deepEqual(coordinates, { attachment: file });
        return { bytes: file.bytes, name: file.name, mediaType: payload.mediaType, data: (async function* () {
          yield Buffer.from('a');
          yield Buffer.from('bc');
        })() };
      },
      async read(kind, coordinates) {
        reads.push({ kind, coordinates });
        if (wait) return new Promise((resolve) => { finish = resolve; });
        return payload;
      },
    },
  });
  const connection = attachmentConnection();
  t.after(() => connection.cancel());
  const detail = await bridge.dispatch('session.watch', { id: 'session-1', transcript: true }, connection, { watchGeneration: 1 });
  assert.deepEqual(detail.transcript.entries[0].attachments, [{ kind: 'video', name: 'clip.mov', id: 'video-user:0', seq: 1 }]);
  assert.equal(JSON.stringify(detail).includes(dataBase64), false);
  const params = { id: 'session-1', kind: 'video', attachmentId: 'video-user:0', seq: 1 };
  assert.deepEqual(await bridge.dispatch('session.attachment', params, connection), payload);
  assert.deepEqual(reads, [{ kind: 'video', coordinates: { attachment: file } }]);
  for (const patch of [
    { id: 'session-2' }, { attachmentId: '/private/clip.mov' }, { seq: 2, attachmentId: 'context-file:0' },
  ]) await assert.rejects(bridge.dispatch('session.attachment', { ...params, ...patch }, connection), { code: 'NOT_FOUND' });
  assert.equal(reads.length, 1);
  for (const patch of [{ id: 'other' }, { attachmentId: 'context-file:0', seq: 2 }, { path: '/private/video.mov' }]) {
    await assert.rejects(bridge.openVideo({ id: 'session-1', attachmentId: 'video-user:0', seq: 1, ...patch }, connection),
      { code: Object.hasOwn(patch, 'path') ? 'BAD_REQUEST' : 'NOT_FOUND' });
  }
  const stream = await bridge.openVideo({ id: 'session-1', attachmentId: 'video-user:0', seq: 1 }, connection);
  const iterator = stream.data[Symbol.asyncIterator]();
  assert.deepEqual((await iterator.next()).value, Buffer.from('a'));
  assert.deepEqual(await bridge.dispatch('session.attachment', {
    id: 'session-1', kind: 'video', attachmentId: 'queue:queued-video:0',
  }, connection), payload);
  await assert.rejects(bridge.dispatch('session.attachment', {
    id: 'session-1', kind: 'video', attachmentId: 'queue:context-video:0',
  }, connection), { code: 'NOT_FOUND' });
  wait = true;
  const pending = bridge.dispatch('session.attachment', params, connection);
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(typeof finish, 'function');
  connection.watchGeneration++;
  await assert.rejects(iterator.next(), { code: 'NOT_FOUND' });
  finish(payload);
  await assert.rejects(pending, { code: 'NOT_FOUND' });
});

test('conversation images are authenticated watch-scoped references without bytes in snapshots', async () => {
  const data = Buffer.from('private-image').toString('base64');
  const { bridge } = makeHarness({ snapshot: {
    type: 'snapshot', projections: { values: {} }, records: [
      surface('user/message', 1, 1_000, {
        id: 'photo-user', source: { kind: 'user' }, content: [
          { type: 'text', text: 'Inspect the picture' },
          { type: 'image', mediaType: 'image/png', data, name: 'picture.png' },
        ],
      }),
    ],
  } });
  const connection = attachmentConnection();
  const detail = await bridge.dispatch('session.watch', { id: 'session-1', transcript: true }, connection, { watchGeneration: 1 });
  assert.equal(JSON.stringify(detail).includes(data), false);
  assert.deepEqual(detail.transcript.entries[0].attachments, [{ kind: 'image', name: 'picture.png', id: 'photo-user:1', seq: 1 }]);
  assert.deepEqual(await bridge.dispatch('session.attachment', {
    id: 'session-1', attachmentId: 'photo-user:1',
  }, connection), { mediaType: 'image/png', data });
  for (const params of [
    { id: 'session-2', attachmentId: 'photo-user:1' },
    { id: 'session-1', attachmentId: '/etc/passwd' },
    { id: 'session-1', attachmentId: 'https://example.com/private.png' },
    { id: 'session-1', attachmentId: 'photo-user:0' },
  ]) {
    await assert.rejects(bridge.dispatch('session.attachment', params, connection), { code: 'NOT_FOUND' });
  }
  connection.watchGeneration = 2;
  await assert.rejects(bridge.dispatch('session.attachment', { id: 'session-1', attachmentId: 'photo-user:1' }, connection), { code: 'NOT_FOUND' });
  connection.watchGeneration = 1;
  await connection.cancel();
  await assert.rejects(bridge.dispatch('session.attachment', { id: 'session-1', attachmentId: 'photo-user:1' }, connection), { code: 'NOT_FOUND' });
});

test('Markdown images read only persisted assistant destinations and reject a changed watch or invalid file payload', async () => {
  const data = Buffer.from('image-bytes').toString('base64');
  const records = [surface('assistant/message', 1, 1_000, { message: {
    id: 'answer', content: [{ type: 'text', text: '![image](/workspace/picture.png)\n\n[not an image](/private.txt)' }],
  } })];
  let reply = { mediaType: 'image/png', dataBase64: data };
  let duringRead = () => {};
  const reads: unknown[] = [];
  const { bridge } = makeHarness({
    snapshot: { type: 'snapshot', projections: { values: {} }, records },
    responses: { 'session/events': { records } },
    conversationReads: { async read(kind: string, coordinates: unknown) {
      reads.push([kind, coordinates]);
      duringRead();
      return reply;
    } },
  });
  const connection = attachmentConnection();
  try {
    await bridge.dispatch('session.watch', { id: 'session-1', transcript: true }, connection, { watchGeneration: 1 });
    const params = { id: 'session-1', source: '/workspace/picture.png', seq: 1 };
    assert.deepEqual(await bridge.dispatch('session.attachment', params, connection), { mediaType: 'image/png', data });
    for (const source of ['/private.txt', '/etc/passwd', 'https://example.com/image.png']) {
      await assert.rejects(bridge.dispatch('session.attachment', { ...params, source }, connection), { code: 'NOT_FOUND' });
    }
    assert.deepEqual(reads, [['file', { path: '/workspace/picture.png' }]]);
    for (const invalid of [
      { mediaType: 'text/html', dataBase64: data },
      { mediaType: 'image/png', dataBase64: 'not!base64' },
    ]) {
      reply = invalid;
      await assert.rejects(bridge.dispatch('session.attachment', params, connection),
        (error: any) => ['INVALID_ATTACHMENT', 'LIMIT_EXCEEDED'].includes(error.code));
    }
    reply = { mediaType: 'image/png', dataBase64: data };
    duringRead = () => { connection.watchGeneration++; };
    await assert.rejects(bridge.dispatch('session.attachment', params, connection), { code: 'NOT_FOUND' });
  } finally { await connection.cancel(); }
});

// 2026-11-27: an agent's answer put each picture on the line under a line of text, which the phone draws inline (no tap to open it); the older ones had a blank line before.
test('an image under a line of text in an assistant answer reaches the phone as a picture of its own, with the destination unchanged', async () => {
  const text = 'First picture:\n![one](/workspace/one.png)\n\nSecond one, a sentence with ![inline](/workspace/two.png) in it';
  const records = [
    surface('turn/start', 1, 100, { turn: 1 }),
    surface('assistant/message', 2, 150, { turn: 1, message: { id: 'answer', content: [{ type: 'text', text }] } }),
    surface('turn/end', 3, 200, { turn: 1, reason: { kind: 'completed' } }),
  ];
  const { bridge } = makeHarness({ snapshot: { type: 'snapshot', records, cursor: 3, projections: { values: {} } } });
  const connection = attachmentConnection();
  try {
    const detail = await bridge.dispatch('session.watch', { id: 'session-1', transcript: true }, connection, { watchGeneration: 1 });
    const seen = JSON.stringify(detail.transcript);
    assert.ok(seen.includes(JSON.stringify('First picture:\n\n![one](/workspace/one.png)\n\nSecond one, a sentence with ![inline](/workspace/two.png) in it').slice(1, -1)),
      'a blank line before the picture; the one inside a sentence is left in it');
  } finally { await connection.cancel(); }
});

test('conversation images reject injected context, external URLs and invalid data', async () => {
  const data = Buffer.from('image').toString('base64');
  const { bridge } = makeHarness({ snapshot: {
    type: 'snapshot', projections: { values: {} }, records: [
      surface('user/message', 1, 1_000, {
        id: 'context', source: { kind: 'plugin' }, content: [{ type: 'image', mediaType: 'image/png', data }],
      }),
      surface('user/message', 2, 1_100, {
        id: 'bad', source: { kind: 'user' }, content: [
          { type: 'image', mediaType: 'image/svg+xml', data },
          { type: 'image', mediaType: 'image/png', url: 'https://example.com/image.png' },
          { type: 'image', mediaType: 'image/png', data: 'not!base64' },
        ],
      }),
    ],
  } });
  const connection = attachmentConnection();
  await bridge.dispatch('session.watch', { id: 'session-1', transcript: true }, connection, { watchGeneration: 1 });
  for (const attachmentId of ['context:0', 'bad:0', 'bad:1']) {
    await assert.rejects(bridge.dispatch('session.attachment', { id: 'session-1', attachmentId }, connection), { code: 'NOT_FOUND' });
  }
  await assert.rejects(bridge.dispatch('session.attachment', { id: 'session-1', attachmentId: 'bad:2' }, connection), { code: 'INVALID_ATTACHMENT' });
  await connection.cancel();
});

test('queue actions use the exact host operation, reject arbitrary actions and preserve failures', async () => {
  const { bridge, calls } = makeHarness();
  for (const action of ['edit', 'remove', 'steer']) {
    await bridge.dispatch('session.queue.update', { id: 'session-1', itemId: 'queue-1', action, text: 'new text' }, {});
  }
  assert.deepEqual(calls.filter((call) => call.endpoint === 'session/updateQueue').map((call) => call.args[0]), [
    { sessionId: 'session-1', itemId: 'queue-1', action: { kind: 'edit', content: [{ type: 'text', text: 'new text' }] } },
    { sessionId: 'session-1', itemId: 'queue-1', action: { kind: 'remove' } },
    { sessionId: 'session-1', itemId: 'queue-1', action: { kind: 'steer' } },
  ]);
  for (const params of [
    { action: 'execute', text: 'command' }, { action: 'edit', text: ' ' },
    { action: 'edit', text: 'x'.repeat(60_001) },
  ]) {
    await assert.rejects(bridge.dispatch('session.queue.update', { id: 'session-1', itemId: 'queue-1', ...params }, {}), { code: 'BAD_REQUEST' });
  }
  const failing = makeHarness({ responses: { 'session/updateQueue': { ok: false, error: { code: 'session/queue-item-not-found' } } } });
  await assert.rejects(failing.bridge.dispatch('session.queue.update', { id: 'session-1', itemId: 'old', action: 'remove' }, {}), { code: 'UPSTREAM_ERROR' });
});

test('native sidebar and search return cold list hints without waiting for per-session history reads', async () => {
  let release;
  let timer;
  const pending = new Promise((resolve) => { release = resolve; });
  const rows = Array.from({ length: 128 }, (_, index) => ({
    sessionId: `cold-${index}`, updatedAt: index,
    ...(index ? { projections: { kind: 'cached', values: {
      title: `Conversation ${index}`, modelSelection: { next: { provider: 'codex', model: 'gpt' } },
    } } } : {}),
  }));
  const { bridge, calls } = makeHarness({
    rows,
    sessionActivity: () => ({ agent: 'codex', title: 'Indexed conversation', state: 'finished', sessionState: 'unread', lastActivityAt: Date.now() - 60_000 }), // handled a minute ago: a finished run unhandled for 72 hours reads Idle (2026-11-07, 72 hours since 2026-11-14)
    responses: {
      'session/projections': () => pending,
      'session/search': { items: [{ sessionId: 'cold-1', snippet: 'Matching text' }] },
    },
  });
  try {
    const result = await Promise.race([
      bridge.dispatch('session.list', {}, {}),
      new Promise((_, reject) => { timer = setTimeout(() => reject(new Error('List waited for cold histories')), 500); }),
    ]);
    assert.equal(result.length, rows.length);
    assert.equal(result[0].agent, 'codex', 'The activity index covers older rows without model hints.');
    assert.equal(result[0].sessionState, 'unread');
    assert.equal(result[0].title, 'Indexed conversation', 'Use an existing indexed title when DSH has no cached title.');
    assert.equal(result[1].title, 'Conversation 1');
    assert.equal((await bridge.dispatch('session.list', {}, {}))[1].agent, 'codex');
    const search = await bridge.dispatch('session.search', { query: 'Matching' }, {});
    assert.equal(search.items[0].session.title, 'Conversation 1');
    assert.equal(calls.filter((call) => call.endpoint === 'session/projections').length, 0);
  } finally {
    clearTimeout(timer);
    release({ values: {} });
  }
});

test('missing sidebar decoration is bounded, coalesced and reused instead of blocking the list', async () => {
  let release;
  const pending = new Promise((resolve) => { release = resolve; });
  const rows = Array.from({ length: 32 }, (_, index) => ({ sessionId: `uncached-${index}`, updatedAt: index }));
  const { bridge, calls } = makeHarness({ rows, responses: { 'session/projections': () => pending } });
  try {
    const started = performance.now();
    const listed = await bridge.dispatch('session.list', {}, {});
    assert.equal(listed.length, rows.length);
    assert.ok(performance.now() - started < 500, 'A pending cold read must not delay the sidebar.');
    assert.equal(calls.filter((call) => call.endpoint === 'session/projections').length, 4);
    await bridge.dispatch('session.list', {}, {});
    assert.equal(calls.filter((call) => call.endpoint === 'session/projections').length, 4, 'Refreshes share the background work.');
    release({ values: { title: { title: 'Loaded title' }, modelSelection: { next: { provider: 'claude', model: 'sonnet' } } } });
    await new Promise((resolve) => setImmediate(resolve));
    const warmed = await bridge.dispatch('session.list', {}, {});
    assert.ok(warmed.every((row) => row.title === 'Loaded title' && row.agent === 'claude'));
    assert.equal(calls.filter((call) => call.endpoint === 'session/projections').length, rows.length);
  } finally {
    release({ values: {} });
    await new Promise((resolve) => setImmediate(resolve));
  }
});

test('a conversation is pinned, unpinned and archived through DSH, validated, and never deleted', async () => {
  const { bridge, calls } = makeHarness();
  await bridge.dispatch('session.pin', { id: 's1', pinned: true }, {});
  await bridge.dispatch('session.pin', { id: 's1', pinned: false }, {});
  await bridge.dispatch('session.archive', { id: 's2' }, {});
  assert.deepEqual(calls.map((call) => [call.endpoint, call.args[0]]), [
    ['workspace/pinSession', { sessionId: 's1' }],
    ['workspace/unpinSession', { sessionId: 's1' }],
    ['workspace/archiveSession', { sessionId: 's2' }],
  ]);
  // The phone cannot add what DSH did not ask for, such as stopping running work.
  await bridge.dispatch('session.archive', { id: 's3', stopActivity: true }, {});
  assert.deepEqual(calls.at(-1)?.args[0], { sessionId: 's3' });

  const before = calls.length;
  for (const [method, params] of [
    ['session.pin', { id: 's1' }],
    ['session.pin', { id: 's1', pinned: 'yes' }],
    ['session.pin', { pinned: true }],
    ['session.pin', { id: '', pinned: true }],
    ['session.archive', {}],
    ['session.archive', { id: 7 }],
  ] as const) {
    await assert.rejects(bridge.dispatch(method, params, {}), { code: 'BAD_REQUEST' }, `${method} ${JSON.stringify(params)}`);
  }
  assert.equal(calls.length, before, 'nothing invalid reaches DSH');
  assert.ok(!NATIVE_METHODS.includes('session.delete'), 'DSH has no session deletion, so the phone has none');
});

test('a line of the group chat is its command in the thread with what it said attached, and the lines the owner hid are left out of 嘟嘟\'s thread only', async () => {
  const line = { v: 1, kind: 'reply', issue: { id: 9, ref: 'DUD-9', title: 'x', agent: 'codex' }, text: '结论', to: 'cmd-at', answer: 'answer', at: 5 };
  const records = [
    surface('command/run', 1, 100, { commandId: 'cmd-say', name: 'dudu-say', args: 'reply abc', source: { kind: 'user' } }),
    surface('command/done', 2, 110, { commandId: 'cmd-say', kind: 'success', text: 'DUD-9: 结论' }),
    surface('command/run', 3, 120, { commandId: 'cmd-card', name: 'dudu-card', args: 'todo', source: { kind: 'user' } }),
    surface('command/done', 4, 130, { commandId: 'cmd-card', kind: 'success' }),
  ];
  const harness = (assistantId: string) => makeHarness({
    snapshot: { type: 'snapshot', records, cursor: 4, hasMore: false, projections: { values: {} } },
    assistant: { state: () => ({ sessionId: assistantId }), groupOf: (id: string) => (id === 'cmd-say' ? line : null), hidden: () => new Set([3]), cardOf: () => null },
  });
  const watch = async (id: string) => (await harness(id).bridge.dispatch('session.watch', { id: 'session-1', transcript: true }, attachmentConnection(), { watchGeneration: 1 })).transcript.entries;
  const mine = await watch('session-1');
  assert.deepEqual(mine.find((entry: any) => entry.commandId === 'cmd-say').group, line);
  assert.equal(mine.some((entry: any) => entry.commandId === 'cmd-card'), false, 'the card that was hidden is not in the thread');
  const another = await watch('some-other-session');
  assert.equal(another.some((entry: any) => entry.commandId === 'cmd-card'), true, 'what is hidden in the assistant\'s thread is not hidden anywhere else');
});

test('group reply deltas publish through the current native watch without adding transcript events, and cancel releases the subscription', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  let line: Record<string, unknown> = { v: 1, kind: 'at', issue: { id: 9, ref: 'DUD-9', title: 'x', agent: 'claude' }, text: 'Continue', at: 5 };
  let changed: () => void = () => {};
  let released = false;
  const records = [
    surface('command/run', 1, 100, { commandId: 'cmd-at', name: 'dudu-say', args: 'at abc', source: { kind: 'user' } }),
    surface('command/done', 2, 110, { commandId: 'cmd-at', kind: 'success', text: '@DUD-9 Continue' }),
  ];
  const { bridge } = makeHarness({
    snapshot: { type: 'snapshot', records, cursor: 2, hasMore: false, projections: { values: {} } },
    assistant: {
      state: () => ({ sessionId: 'session-1' }),
      groupOf: (id: string) => id === 'cmd-at' ? line : null,
      onGroupChange: (listener: () => void) => { changed = listener; return () => { released = true; }; },
    },
  });
  const connection = attachmentConnection();
  const events: { topic: string; payload: any }[] = [];
  connection.sendEvent = (topic: string, payload: unknown) => events.push({ topic, payload });
  t.after(() => connection.stopWatch());
  const watchId = '9b7c23d6-8c61-44ac-849b-6300d21ea063';
  const initial = await bridge.dispatch('session.watch', { id: 'session-1', watchId, transcript: true }, connection, { watchGeneration: 1 });
  line = { ...line, liveReply: { text: 'First', at: 120 } };
  changed();
  line = { ...line, liveReply: { text: 'First words', at: 120 } };
  changed();
  t.mock.timers.tick(100);
  assert.equal(events.length, 1, 'text deltas use the existing 100 ms publication throttle');
  assert.equal(events[0].topic, 'session.snapshot');
  const detail = events[0].payload;
  assert.equal(detail.watchId, watchId);
  assert.equal(detail.session.id, initial.session.id);
  assert.equal(detail.transcript.throughSeq, initial.transcript.throughSeq);
  assert.equal(detail.transcript.entries.length, initial.transcript.entries.length);
  assert.deepEqual(detail.transcript.entries[0].group.liveReply, { text: 'First words', at: 120 });
  changed(); // A pending publication is cancelled with its watch.
  await connection.stopWatch();
  assert.equal(released, true);
  changed(); // Even an already queued callback cannot publish on a later watch.
  t.mock.timers.tick(100);
  assert.equal(events.length, 1);
});

test('a quick button\'s card is its command in the thread with what it listed attached; any other command, an unknown card and a failed one stay plain', async () => {
  const card = { v: 1, kind: 'todo', at: 5, total: 1, rows: [{ id: 9, ref: 'DUD-9', title: 'x', agent: 'codex', sessionState: 'unread', status: 'todo', statusType: 'todo', priority: 'none', updatedAt: 1 }] };
  const records = [
    surface('command/run', 1, 100, { commandId: 'cmd-card', name: 'dudu-card', args: 'todo', source: { kind: 'user' } }),
    surface('command/done', 2, 110, { commandId: 'cmd-card', kind: 'success', text: 'DUD-9 x' }),
    surface('command/run', 3, 120, { commandId: 'cmd-gone', name: 'dudu-card', args: 'info', source: { kind: 'user' } }),
    surface('command/done', 4, 130, { commandId: 'cmd-gone', kind: 'success' }),
    surface('command/run', 5, 140, { commandId: 'cmd-bad', name: 'dudu-card', args: 'task', source: { kind: 'user' } }),
    surface('command/done', 6, 150, { commandId: 'cmd-bad', kind: 'error', text: 'unavailable' }),
    surface('command/run', 7, 160, { commandId: 'cmd-other', name: 'compact', source: { kind: 'user' } }),
    surface('command/done', 8, 170, { commandId: 'cmd-other', kind: 'success', text: 'ok' }),
  ];
  const kept = new Map([['cmd-card', card], ['cmd-bad', card], ['cmd-other', card]]);
  const { bridge } = makeHarness({
    snapshot: { type: 'snapshot', records, cursor: 8, hasMore: false, projections: { values: {} } },
    assistant: { cardOf: (id: string) => kept.get(id) ?? null },
  });
  const detail = await bridge.dispatch('session.watch', { id: 'session-1', transcript: true }, attachmentConnection(), { watchGeneration: 1 });
  const byId = Object.fromEntries(detail.transcript.entries.map((entry: any) => [entry.commandId, entry]));
  assert.deepEqual(byId['cmd-card'].card, card);
  assert.equal(byId['cmd-card'].summary, 'DUD-9 x', 'the plain list stays as the summary');
  assert.equal('card' in byId['cmd-gone'], false, 'a card that is no longer known is the plain command');
  assert.equal('card' in byId['cmd-bad'], false, 'a command that failed has no card');
  assert.equal('card' in byId['cmd-other'], false, 'only the card command carries one');
});

// The phone lists agents by the id the plugin names them with (the app draws one it has no special case for under its own name): Pi, and the next harness, are not left out.
test('a session of a harness other than Claude and Codex is told to the phone with its own agent id', async () => {
  const rows = [{ sessionId: 's-pi', updatedAt: 1, projections: { kind: 'cached', values: { title: 'Pi work', modelSelection: { next: { provider: 'pi', model: 'x/y' } } } } }];
  const { bridge } = makeHarness({ rows });
  const [session] = await bridge.dispatch('session.list', {}, {});
  assert.equal(session.agent, 'pi');
});

test('a conversation opens from the session row the bridge already holds, and a slow list of all sessions is not waited for', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'] });
  let lists = 0;
  const row = { sessionId: 'session-1', title: 'Current session', status: 'running', updatedAt: 123 };
  const { bridge, calls } = makeHarness({
    snapshot: { type: 'snapshot', projections: { values: {} }, records: [] },
    responses: { 'session/list': () => (++lists === 1 ? { items: [row] } : new Promise(() => {})) },
  });
  assert.equal((await bridge.dispatch('session.open', { id: 'session-1' }, {}) as any).session.id, 'session-1');
  t.mock.timers.tick(5_000); // the list the bridge holds is now older than its cache allows
  // DSH's list does not come (it took 12 to 27 seconds under load): the held row opens the conversation at once.
  const again = bridge.dispatch('session.open', { id: 'session-1' }, {});
  const outcome = await Promise.race([again, new Promise((done) => setImmediate(() => done('still waiting for the list')))]);
  assert.equal((outcome as any).session?.id, 'session-1', String(outcome));
  assert.equal(calls.filter(({ endpoint }) => endpoint === 'session/list').length, 2, 'and the list is asked for again in the background');
});

test('live projection changes of DSH 0.2.2+ (`changes`) and of 0.2.1 (`key`, `value`) both reach the phone; an older seq never overwrites', async () => {
  const { applyControlFrame } = await import('../host/native-bridge.mjs');
  const state = { values: {} as Record<string, unknown>, projectionSeqs: new Map() };
  const todos = [{ content: 'Build', status: 'in_progress' }];
  assert.equal(applyControlFrame(state, { type: 'projection', sessionId: 's', seq: 5, changes: [{ key: 'todos', val: todos }, { key: 'goal', val: null }] }, 's'), true);
  assert.deepEqual(state.values.todos, todos);
  assert.equal(applyControlFrame(state, { type: 'projection', sessionId: 's', seq: 4, changes: [{ key: 'todos', val: [] }] }, 's'), false);
  assert.deepEqual(state.values.todos, todos);
  assert.equal(applyControlFrame(state, { type: 'projection', sessionId: 'other', seq: 9, changes: [{ key: 'todos', val: [] }] }, 's'), false);
});
