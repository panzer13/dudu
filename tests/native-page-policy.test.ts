import assert from 'node:assert/strict';
import test from 'node:test';
import {
  acceptPageResult,
  allowPageCall,
  initializePagePolicy,
  pageStreamItem,
} from '../host/native-page-policy.mjs';

const parentSession = 'session-parent';
const thirdPartyMarketReads = [
  'dshMarket/registry',
  'dshMarket/installed',
  'dshMarket/status',
  'dshMarket/updates',
  'dshMarket/bundleOrder',
  'dshMarket/presets',
  'dshMarket/snapshots',
  'dshMarket/hostRecovery',
];
const sessionAddress = (sessionId = parentSession) => ({ kind: 'session', sessionId });
const pageFor = (kind, sessionId = parentSession) => {
  const page = { kind, sessionId };
  initializePagePolicy(page);
  return page;
};
const invoke = (page, endpoint, args) => allowPageCall(page, endpoint, args, false);
const stream = (page, endpoint, args) => allowPageCall(page, endpoint, args, true);

test('live tool results are read only in the requested conversation view', () => {
  const request = { sessionId: parentSession, seq: 12 };
  for (const kind of ['trace', 'view']) {
    const page = pageFor(kind);
    assert.equal(stream(page, 'toolResults/watch', { request }), true);
    assert.equal(invoke(page, 'toolResults/watch', { request }), false);
    for (const invalid of [
      { ...request, sessionId: 'another-session' },
      { ...request, seq: -1 },
      { ...request, seq: 1.2 },
      { ...request, seq: Number.MAX_SAFE_INTEGER + 1 },
      { sessionId: parentSession },
      { ...request, path: '/tmp' },
    ]) assert.equal(stream(page, 'toolResults/watch', { request: invalid }), false);
  }
  for (const kind of ['plugins', 'settings', 'panel', 'tools', 'context', 'team']) {
    assert.equal(stream(pageFor(kind), 'toolResults/watch', { request }), false);
  }
});

test('background job subscriptions stay on the page session and cannot control jobs', () => {
  const page = pageFor('trace');
  assert.equal(stream(page, 'job/list', { request: { sessionId: parentSession } }), true);
  assert.equal(stream(page, 'job/list', { request: { sessionId: 'another-session' } }), false);
  assert.equal(stream(page, 'job/list', { request: { sessionId: parentSession, jobId: 'job-1' } }), false);
  assert.equal(stream(pageFor('settings'), 'job/list', { request: { sessionId: parentSession } }), false);
  assert.equal(invoke(page, 'job/kill', { request: { sessionId: parentSession, jobId: 'job-1' } }), false);
});

test('current command and skill catalogs stay scoped and do not admit execution', () => {
  const page = pageFor('trace');
  for (const key of ['agent', 'agentId']) {
    assert.equal(invoke(page, 'commands/list', { [key]: parentSession }), true);
    assert.equal(invoke(page, 'commands/list', { [key]: 'another-session' }), false);
  }
  assert.equal(invoke(page, 'commands/list', { agent: parentSession, agentId: parentSession }), false);
  assert.equal(invoke(page, 'skills/list', { request: { sessionId: parentSession } }), true);
  assert.equal(invoke(page, 'skills/list', { request: { sessionId: 'another-session' } }), false);
  assert.equal(invoke(page, 'skills/list', { request: { sessionId: parentSession, path: '/tmp' } }), false);
  assert.equal(invoke(pageFor('settings'), 'skills/list', { request: { sessionId: parentSession } }), false);
  assert.equal(stream(page, 'skills/list', { request: { sessionId: parentSession } }), false);
  assert.equal(invoke(page, 'commands/execute', { agentId: parentSession, line: 'read' }), false);
});

test('embedded pages reject the retired resource terminal calls and streams', () => {
  for (const kind of ['plugins', 'trace', 'context', 'team', 'tools', 'settings', 'panel', 'view', 'dock']) {
    const page = pageFor(kind);
    for (const endpoint of ['terminal/environment', 'terminal/shells', 'terminal/list',
      'terminal/create', 'terminal/rename', 'terminal/close']) {
      assert.equal(invoke(page, endpoint, { agentId: parentSession, id: 'terminal-one' }), false);
    }
    for (const endpoint of ['terminal/attach', 'terminal/retain']) {
      assert.equal(stream(page, endpoint, { agentId: parentSession, id: 'terminal-one' }), false);
    }
  }
});

test('session read and follow calls require named, identity-scoped request objects', () => {
  const page = pageFor('trace');
  assert.equal(invoke(page, 'session/projections', {
    request: { sessionId: parentSession },
  }), true);
  assert.equal(invoke(page, 'session/page', {
    request: {
      address: sessionAddress(),
      throughSeq: 12,
      beforeSeq: 8,
      maxMessages: 50,
      turnWindow: { minMessages: 10, minTurns: 1 },
    },
  }), true);
  // DSH 0.4's name for the same read.
  assert.equal(invoke(page, 'session/events', { request: { address: sessionAddress(), throughSeq: 12, beforeSeq: 8 } }), true);
  assert.equal(invoke(page, 'session/events', { request: { address: sessionAddress('session-other'), throughSeq: 12 } }), false);
  // The captured dsh-context Wt reader requests this exact one-past cursor.
  assert.equal(invoke(page, 'session/page', {
    request: {
      address: sessionAddress(),
      throughSeq: 12,
      beforeSeq: 13,
    },
  }), true);
  assert.equal(stream(page, 'session/follow', {
    request: {
      address: sessionAddress(),
      assistantStream: true,
      maxMessages: 50,
      turnWindow: { minMessages: 10, minTurns: 1 },
    },
  }), true);
  for (const activate of [true, false]) {
    assert.equal(stream(page, 'session/follow', {
      request: { address: sessionAddress(), activate, assistantStream: true },
    }), true);
  }
  assert.equal(stream(page, 'session/follow', {
    request: { address: sessionAddress(), activate: 'true' },
  }), false);

  for (const request of [
    { address: sessionAddress('session-other'), throughSeq: 12 },
    { address: { kind: 'session', sessionId: parentSession, path: '/tmp' }, throughSeq: 12 },
    { address: sessionAddress(), throughSeq: 12, beforeSeq: 14 },
    { address: sessionAddress(), throughSeq: 12, extra: true },
  ]) {
    assert.equal(invoke(page, 'session/page', { request }), false);
  }
  assert.equal(invoke(page, 'session/page', [{
    address: sessionAddress(), throughSeq: 12,
  }]), false);
  assert.equal(stream(page, 'session/follow', {
    request: { address: sessionAddress(), assistantStream: false },
  }), false);
  assert.equal(invoke(page, 'session/projections', {
    request: { sessionId: 'session-other' },
  }), false);
  assert.equal(invoke(pageFor('plugins'), 'session/page', {
    request: { address: sessionAddress(), throughSeq: 1 },
  }), false);
});

test('team pages can address only subagents learned from the parent session', () => {
  const page = pageFor('team');
  const request = (childSessionId, parentSessionId = parentSession, mode = 'continuable') => ({
    request: {
      address: { kind: 'subagent', parentSessionId, childSessionId, mode },
      throughSeq: 5,
    },
  });

  assert.equal(invoke(page, 'session/page', request('child-1')), false);
  acceptPageResult(page, 'session/projections', {
    ok: true,
    value: {
      values: {
        agentTeam: { members: [{ id: 'child-1', name: 'Allowed' }] },
        subagentCatalog: [{ id: 'child-2', name: 'Also allowed' }],
      },
    },
  });
  assert.equal(invoke(page, 'session/page', request('child-1')), true);
  assert.equal(invoke(page, 'session/page', request('child-2')), true);
  assert.equal(invoke(page, 'session/page', request('child-1', 'session-other')), false);
  assert.equal(invoke(page, 'session/page', request('child-1', parentSession, 'invalid')), false);
  assert.equal(invoke(pageFor('trace'), 'session/page', request('child-1')), false);
});

test('nested catalogs grant only their exact parent-child edges and ignore unrelated projections', () => {
  const page = pageFor('team');
  const request = (parentSessionId, childSessionId) => ({
    request: { address: { kind: 'subagent', parentSessionId, childSessionId, mode: 'continuable' }, throughSeq: 5 },
  });
  const projections = {
    [parentSession]: { values: {
      agentTeam: { enabled: true, tasks: [] },
      subagentCatalog: [
        { id: 'child', name: 'reviewer', mode: 'continuable' },
        { id: 'external-id', name: 'native-worker', mode: 'external' },
      ],
    } },
    child: { values: { subagentCatalog: [{ id: 'nested', name: 'checker', mode: 'continuable' }] } },
    unrelated: { values: { subagentCatalog: [{ id: 'foreign', mode: 'continuable' }] } },
  };
  const baseline = pageStreamItem(page, 'session/control', { type: 'baseline', value: { projections } });
  assert.deepEqual(Object.keys(baseline.value.projections), [parentSession, 'child']);
  assert.equal(invoke(page, 'session/page', request(parentSession, 'child')), true);
  assert.equal(invoke(page, 'session/page', request('child', 'nested')), true);
  for (const [parent, child] of [[parentSession, 'nested'], ['child', 'child'], ['unrelated', 'foreign'], [parentSession, 'foreign'], [parentSession, 'external-id']]) {
    assert.equal(invoke(page, 'session/page', request(parent, child)), false);
  }
  assert.equal(invoke(page, 'session/projections', { request: { sessionId: 'external-id' } }), false, 'external provider identities do not authorize local DSH sessions');
  acceptPageResult(page, 'session/projections', { values: { subagentCatalog: [{ id: 'foreign' }] } }, { request: { sessionId: 'unrelated' } });
  assert.equal(page.sessionIds.has('foreign'), false);
  pageStreamItem(page, 'session/control', { type: 'projection', sessionId: 'child', changes: [{ key: 'agentTeam', val: { enabled: true, tasks: [] } }] });
  assert.equal(invoke(page, 'session/page', request('child', 'nested')), true, 'a task-board update cannot discard the child catalog');
  pageStreamItem(page, 'session/control', { type: 'projection', sessionId: 'child', changes: [{ key: 'subagentCatalog', val: [] }] });
  assert.equal(invoke(page, 'session/page', request('child', 'nested')), false);
});

test('dsh-context reads are page-kind and session scoped with fixed arguments', () => {
  const context = pageFor('context');
  assert.equal(invoke(context, 'dshContext/detail', { sessionId: parentSession }), true);
  assert.equal(invoke(context, 'dshContext/skills', { sessionId: parentSession }), true);
  assert.equal(invoke(context, 'dshContext/detail', { sessionId: 'session-other' }), false);
  assert.equal(invoke(context, 'dshContext/skills', {
    sessionId: parentSession,
    cwd: '/tmp',
  }), false);
  assert.equal(invoke(context, 'dshContext/fleet', { sessionId: parentSession }), false);

  const team = pageFor('team');
  acceptPageResult(team, 'session/projections', {
    ok: true,
    value: { values: { subagentCatalog: [{ id: 'child-1', name: 'Allowed' }] } },
  });
  assert.equal(invoke(team, 'dshContext/detail', { sessionId: 'child-1' }), true);
  assert.equal(invoke(team, 'dshContext/skills', { sessionId: parentSession }), true);
  assert.equal(invoke(team, 'dshContext/fleet', { sessionId: parentSession }), true);
  assert.equal(invoke(team, 'dshContext/fleet', { sessionId: 'child-1', full: true }), true);
  assert.equal(invoke(team, 'dshContext/fleet', { sessionId: 'child-1', full: 'yes' }), false);
  assert.equal(invoke(team, 'dshContext/fleet', { sessionId: 'session-other' }), false);
  assert.equal(invoke(team, 'dshContext/fleet', {
    sessionId: parentSession,
    url: 'https://example.com',
  }), false);
  assert.equal(invoke(pageFor('trace'), 'dshContext/detail', { sessionId: parentSession }), false);
  assert.equal(invoke(pageFor('plugins'), 'dshContext/skills', { sessionId: parentSession }), false);
});

test('configuration writes are limited to namespaces learned from describe', () => {
  const page = pageFor('settings');
  const write = {
    ns: 'model',
    patch: { selectedModel: 'model-safe' },
    expectedRevision: 4,
  };
  assert.equal(invoke(page, 'settings/update', write), false);
  acceptPageResult(page, 'settings/describe', {
    ok: true,
    value: { namespaces: [{ ns: 'model' }] },
  });
  assert.equal(invoke(page, 'settings/update', write), true);
  assert.equal(invoke(page, 'settings/update', {
    ...write, ns: 'unseen-namespace',
  }), false);
  assert.equal(invoke(page, 'settings/update', {
    ...write, expectedRevision: -1,
  }), false);
  assert.equal(invoke(pageFor('trace'), 'settings/update', write), false);

  const mutate = {
    ns: 'model',
    ops: [{ op: 'set', path: ['selectedModel'], value: 'model-safe' }],
  };
  assert.equal(invoke(page, 'settings/mutate', mutate), true);
  assert.equal(invoke(page, 'settings/mutate', {
    ...mutate, ops: [{ op: 'set', path: ['__proto__', 'polluted'], value: true }],
  }), false);
  assert.equal(invoke(page, 'settings/mutate', {
    ...mutate, ops: [{ op: 'delete', path: ['selectedModel'] }],
  }), false);
});

test('plugin controls require a matching item from the page inventory', () => {
  const page = pageFor('plugins');
  assert.equal(invoke(page, 'pluginManager/setPluginEnabled', {
    id: 'plugin-known', enabled: false,
  }), false);
  acceptPageResult(page, 'pluginManager/listPlugins', {
    ok: true,
    value: { plugins: [{ entryId: 'plugin-known' }] },
  });
  assert.equal(invoke(page, 'pluginManager/setPluginEnabled', {
    id: 'plugin-known', enabled: false,
  }), true);
  assert.equal(invoke(page, 'pluginManager/setPluginEnabled', {
    id: 'plugin-other', enabled: false,
  }), false);

  assert.equal(invoke(page, 'pluginManager/removeBundle', { name: 'bundle-known' }), false);
  acceptPageResult(page, 'pluginManager/listBundles', {
    ok: true,
    value: { bundles: [{ name: 'bundle-known' }] },
  });
  assert.equal(invoke(page, 'pluginManager/removeBundle', { name: 'bundle-known' }), true);
  assert.equal(invoke(page, 'pluginManager/removeBundle', { name: 'bundle-other' }), false);
});

test('plugin review streams are owner-page scoped and accept only bounded filters', () => {
  const page = pageFor('plugins');
  assert.equal(stream(page, 'forgePanel/reviewCount', {}), true);
  assert.equal(stream(page, 'forgePanel/reviewLists', {
    query: { repository: null, states: ['open'], order: 'updated', author: null },
  }), true);
  assert.equal(stream(page, 'forgePanel/reviewLists', {
    query: { states: ['open', 'all'] },
  }), false);
  assert.equal(stream(pageFor('panel'), 'forgePanel/reviewLists', { query: { states: ['open'] } }), false);
  const reviewPage = pageFor('panel');
  reviewPage.target = 'forge-review';
  assert.equal(stream(reviewPage, 'forgePanel/reviewLists', { query: { states: ['open'] } }), true);
  assert.equal(invoke(page, 'pluginManager/listVersions', { name: 'known-plugin', options: {} }), true);
  assert.equal(invoke(pageFor('settings'), 'pluginManager/listVersions', { name: 'known-plugin', options: {} }), false);
});

test('embedded DSH shell streams expose only empty-argument owner-scoped subscriptions', () => {
  for (const endpoint of ['connectorAccounts/watch', 'deviceHub/presence', 'sessionStatus/follow']) {
    assert.equal(stream(pageFor('plugins'), endpoint, {}), true, endpoint);
    assert.equal(stream(pageFor('plugins'), endpoint, { sessionId: 'other' }), false, endpoint);
    assert.equal(invoke(pageFor('plugins'), endpoint, {}), false, endpoint);
  }
});

test('credentials and market calls require described references and schema-valid queries', () => {
  const page = pageFor('plugins');
  assert.equal(invoke(page, 'credentials/set', { ref: 'provider/key', value: 'secret' }), false);
  assert.equal(invoke(page, 'credentials/describe', { refs: ['provider/key'] }), true);
  assert.equal(invoke(page, 'credentials/set', { ref: 'provider/key', value: 'secret' }), false);

  acceptPageResult(page, 'credentials/describe', {
    ok: false,
    error: { code: 'gateway/unavailable' },
  }, { refs: ['provider/key'] });
  assert.equal(invoke(page, 'credentials/unset', { ref: 'provider/key' }), false);

  acceptPageResult(page, 'credentials/describe', {
    ok: true,
    value: {
      'provider/key': null,
      'provider/unrequested': false,
    },
  }, { refs: ['provider/key'] });
  assert.equal(invoke(page, 'credentials/set', { ref: 'provider/key', value: 'secret' }), true);
  assert.equal(invoke(page, 'credentials/unset', { ref: 'provider/unrequested' }), false);
  assert.equal(invoke(page, 'credentials/unset', { ref: 'unlisted/key' }), false);

  const marketUrl = 'https://market.example/index.json';
  const marketQuery = {
    text: 'tool',
    category: 'coding',
    labels: ['mobile', 'assistant'],
    sort: { kind: 'published', direction: 'desc' },
    offset: 100,
    limit: 50,
    refresh: false,
    fetchedAt: 1720000000000,
  };
  assert.equal(invoke(page, 'pluginMarket/search', { url: marketUrl, query: marketQuery }), false);
  acceptPageResult(page, 'pluginMarket/listIndexes', {
    ok: true,
    value: { indexes: [{ url: marketUrl }] },
  });
  assert.equal(invoke(page, 'pluginMarket/search', { url: marketUrl, query: marketQuery }), true);
  for (const sort of [
    { kind: 'index' },
    { kind: 'relevance' },
    { kind: 'published', direction: 'asc' },
    { kind: 'key', id: 'rating', direction: 'desc' },
  ]) {
    assert.equal(invoke(page, 'pluginMarket/search', {
      url: marketUrl,
      query: { sort, offset: 0, limit: 1 },
    }), true);
  }
  for (const query of [
    'tool',
    { ...marketQuery, unknown: true },
    { ...marketQuery, sort: { kind: 'newest' } },
    { ...marketQuery, sort: { kind: 'key', id: 'rating', direction: 'sideways' } },
    { ...marketQuery, sort: { kind: 'index', direction: 'asc' } },
    { ...marketQuery, offset: -1 },
    { ...marketQuery, offset: 1.5 },
    { ...marketQuery, offset: Number.MAX_SAFE_INTEGER + 1 },
    { ...marketQuery, limit: 0 },
    { ...marketQuery, limit: 101 },
    { ...marketQuery, labels: ['valid', 3] },
    { ...marketQuery, refresh: 'true' },
    { ...marketQuery, fetchedAt: '1720000000000' },
  ]) {
    assert.equal(invoke(page, 'pluginMarket/search', { url: marketUrl, query }), false);
  }
  assert.equal(invoke(page, 'pluginMarket/search', {
    url: 'https://unlisted.example/index.json',
    query: marketQuery,
  }), false);
  assert.equal(invoke(page, 'pluginMarket/setIndexes', {
    urls: ['http://market.example/index.json'],
  }), false);
});

test('agent preset document reads accept only bounded schema strings', () => {
  const page = pageFor('plugins');
  assert.equal(invoke(page, 'agentPresets/read', { agentPreset: 'preset:default' }), true);
  assert.equal(invoke(page, 'agentPresets/read', { agentPreset: '' }), true);
  assert.equal(invoke(page, 'agentPresets/read', { agentPreset: 123 }), false);
  assert.equal(invoke(page, 'agentPresets/read', {
    agentPreset: 'x'.repeat(513),
  }), false);
  assert.equal(invoke(page, 'agentPresets/read', {
    agentPreset: 'preset:default',
    path: '/tmp/other',
  }), false);
});

test('third-party market methods are fixed empty-argument reads on config pages only', () => {
  for (const endpoint of thirdPartyMarketReads) {
    for (const kind of ['settings', 'plugins']) {
      assert.equal(invoke(pageFor(kind), endpoint, {}), true);
      assert.equal(stream(pageFor(kind), endpoint, {}), false);
      for (const key of ['url', 'path', 'header', 'headers', 'body']) {
        assert.equal(invoke(pageFor(kind), endpoint, { [key]: 'https://example.com' }), false);
      }
    }
    for (const kind of ['trace', 'context', 'team', 'tools', 'other']) {
      assert.equal(invoke(pageFor(kind), endpoint, {}), false);
    }
  }
});

test('events stay session scoped and unsupported RPC routes remain unavailable', () => {
  const page = pageFor('trace');
  const foreign = {
    type: 'emit',
    event: 'api-session/activity',
    args: [{ sessionId: 'session-other' }],
  };
  const local = {
    type: 'emit',
    event: 'api-session/activity',
    args: [{ sessionId: parentSession }],
  };
  assert.equal(pageStreamItem(page, '$events', foreign), undefined);
  assert.deepEqual(pageStreamItem(page, '$events', local), local);
  assert.equal(pageStreamItem(page, '$events', {
    type: 'emit',
    event: 'api-session/activity',
    args: [],
  }), undefined);
  assert.equal(pageStreamItem(page, '$events', {
    type: 'emit',
    event: 'api-session/future',
    args: [{ sessionId: parentSession }],
  }), undefined);
  const ready = { type: 'ready', clientId: 'bootstrap', host: { home: '/private/home' } };
  assert.deepEqual(pageStreamItem(page, '$events', ready), ready);
  assert.equal(pageStreamItem(page, '$events', {
    type: 'emit',
    event: 'plugin-manager/changed',
    args: [],
  }), undefined);

  const pluginsPage = pageFor('plugins', undefined);
  const pluginChanged = { type: 'emit', event: 'plugin-manager/changed', args: [] };
  assert.deepEqual(pageStreamItem(pluginsPage, '$events', pluginChanged), pluginChanged);
  const settingsChanged = { type: 'emit', event: 'settings/document-updated', args: [] };
  assert.deepEqual(pageStreamItem(pluginsPage, '$events', settingsChanged), settingsChanged);
  assert.equal(pageStreamItem(pluginsPage, '$events', local), undefined);
  assert.equal(pageStreamItem(pluginsPage, '$events', {
    type: 'emit',
    event: 'schedule/changed',
    args: [],
  }), undefined);
  assert.deepEqual(pageStreamItem(pageFor('settings', undefined), '$events', settingsChanged), settingsChanged);
  assert.equal(pageStreamItem(pageFor('tools'), '$events', settingsChanged), undefined);

  assert.equal(invoke(page, 'commands/execute', { line: 'anything' }), false);
  assert.equal(invoke(page, 'session/create', { request: {} }), false);
  assert.equal(stream(page, 'arbitrary/subscribe', {}), false);
});

test('panels and views added by plugins read through the same allowlist and write nothing', () => {
  const session = (kind: string) => {
    const page: Record<string, unknown> = { kind, sessionId: 'session-1' };
    initializePagePolicy(page);
    return page;
  };

  for (const kind of ['view']) {
    const page = session(kind);
    assert.equal(allowPageCall(page, 'session/projections', { request: { sessionId: 'session-1' } }), true, kind);
    assert.equal(allowPageCall(page, 'session/projections', { request: { sessionId: 'other' } }), false, kind);
    assert.deepEqual(pageStreamItem(page, '$events', {
      type: 'emit', event: 'api-session/status', args: ['session-1'],
    }), { type: 'emit', event: 'api-session/status', args: ['session-1'] }, kind);
    assert.equal(pageStreamItem(page, '$events', { type: 'emit', event: 'api-session/status', args: ['other'] }), undefined, kind);
  }

  const panel: Record<string, unknown> = { kind: 'panel' };
  initializePagePolicy(panel);
  for (const write of [
    ['pluginManager/setPluginEnabled', { id: 'x', enabled: false }],
    ['credentials/set', { ref: 'r', value: 'v' }],
    ['settings/mutate', { ns: 'n', ops: [{ op: 'unset', path: ['a'] }] }],
  ] as const) {
    assert.equal(allowPageCall(panel, write[0], write[1]), false, write[0]);
  }
  assert.ok(pageStreamItem(panel, '$events', { type: 'emit', event: 'schedule/changed', args: [] }));
  assert.equal(pageStreamItem(panel, '$events', { type: 'emit', event: 'credentials/record-updated', args: [] }), undefined);
});
