// The answers a released phone app decodes, built from a plugin checkout, and the shape of each: every path and type that is in it.
//
// `sampleResponses(root)` builds each answer with the plugin under `root/host`, over small fixed fixtures, so the same cases can be run against the plugin of a released
// app (`scripts/record-app-contract.mjs <old checkout>` writes its shapes into tests/fixtures/app-contract-*-shapes.json) and against the plugin of today
// (tests/native-app-contract.test.ts): whatever the old plugin answered, the new one must still answer, as a superset. Values do not matter, only which keys are there and of what type.
import { randomUUID } from 'node:crypto';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';

const NOW = new Date(2026, 10, 7, 12).getTime();
const fail = (code) => { throw Object.assign(new Error(code), { code }); };

/** Every `path:type` in a value; the items of an array share one path. */
export function shapeOf(value, path = '', out = new Set()) {
  const type = value === null ? 'null' : Array.isArray(value) ? 'array' : typeof value;
  if (path) out.add(`${path}:${type}`);
  if (Array.isArray(value)) for (const item of value) shapeOf(item, `${path}[]`, out);
  else if (value && typeof value === 'object') for (const [key, item] of Object.entries(value)) shapeOf(item, path ? `${path}.${key}` : key, out);
  return out;
}

async function sampleVideoReply(load, cwd) {
  const available = await load('host/native-markdown-videos.mjs').then(() => true, () => false);
  if (!available) return {};
  const { createNativeBridge, NATIVE_METHODS } = await load('host/native-bridge.mjs');
  const conversationSync = await load('host/native-conversation-sync.mjs').catch(() => null);
  const id = 'video-session';
  const row = { sessionId: id, title: 'Movie', cwd, status: 'idle', updatedAt: NOW };
  const bridge = createNativeBridge({ rpc: {
    async call(_channel, endpoint) {
      return endpoint === 'session/list' ? { items: [row] } : {};
    },
    async *open(_channel, endpoint) {
      if (endpoint === 'workspace/follow') yield { type: 'baseline', value: { items: [], archivedSessionIds: [id] } };
      if (endpoint === 'session/follow') yield {
        type: 'snapshot', cursor: 1, projections: { values: {} },
        records: [{ type: 'event', event: {
          type: 'assistant/message', seq: 1, time: NOW, surfaceOp: 'append',
          data: { message: { id: 'movie', content: [{ type: 'text', text: '[Movie](movie.mov)' }] } },
        } }],
      };
    },
  } });
  const responses = {
    'session.open (video links)': await bridge.dispatch('session.open', { id, transcript: true }, {
      client: { capabilities: ['conversation.video-links'] },
    }),
    ...(NATIVE_METHODS.includes('session.summary') ? {
      'session.summary (archived)': await bridge.dispatch('session.summary', { id }, {}),
    } : {}),
  };
  if (conversationSync) {
    const watchId = randomUUID();
    const connection = {
      client: { capabilities: [conversationSync.CONVERSATION_SYNC, 'conversation.video-links'] },
      watchGeneration: 1, setWatch() { return true; }, sendEvent() {},
    };
    const initial = await bridge.dispatch('session.watch', { id, watchId, transcript: true }, connection, { watchGeneration: 1 });
    responses['session.watch (conversation sync)'] = initial;
    const sync = conversationSync.createConversationSync(watchId, initial, undefined, () => ({
      ...initial,
      transcript: { ...initial.transcript, throughSeq: 2,
        entries: [...initial.transcript.entries, { id: 'next', type: 'user', seq: 2, text: 'Next message' }] },
    }));
    sync.changed();
    responses['events (conversation sync)'] = { cursor: 0, events: [], conversation: sync.poll(sync.initial.conversationCursor) };
    const { toolPayload } = await load('host/native-conversation.mjs');
    responses['session.tool (conversation sync)'] = toolPayload(
      { type: 'tool/call', data: { name: 'shell', callId: 'call', arguments: { command: 'echo example' } } },
      { type: 'tool/result', data: { message: { toolCallId: 'call', content: [{ type: 'text', text: 'example' }] } } },
      { callId: 'call' }, { compact: true, command: true },
    );
  }
  return responses;
}

async function sampleNativeHTTP(load) {
  const available = await load('host/native-video-cover.mjs').then(() => true, () => false);
  if (!available) return {};
  const { createNativeServer } = await load('host/native-server.mjs');
  const token = 't'.repeat(43);
  const server = await createNativeServer({
    host: '127.0.0.1', port: 0, computer: { id: 'computer', name: 'Computer' },
    pairingStore: { authenticate: async (value) => value === token ? 'phone' : undefined, proof: () => '' },
    dispatch: async () => ({}),
    prepareVideo: async () => ({ source: {}, assertCurrent() {} }),
    readVideoCover: async () => ({ mediaType: 'image/jpeg', data: '/9j/' }),
    relayInfo: () => ({ hostId: 'abcdefghijklmnop' }),
  });
  try {
    async function post(route, body, relayAddress) {
      const response = await fetch(`${relayAddress ?? server.address}/api/v1/${route}`, {
        method: 'POST',
        headers: {
          authorization: `Bearer ${token}`, 'content-type': 'application/json', 'x-dudu-request-id': randomUUID(),
          ...(relayAddress ? { 'x-dudu-relay-mode': 'images' } : {}),
        },
        body: JSON.stringify(body),
      });
      return response.json();
    }
    const params = { id: 'movie', attachmentId: 'message:0', seq: 1 };
    await post('connect', { capabilities: ['conversation.video-stream'] });
    const responses = {
      'file/video/cover': await post('file/video/cover', params),
      'file/video/stream': await post('file/video/stream', params),
    };
    if (server.startRelayListener) {
      const relayAddress = `http://127.0.0.1:${await server.startRelayListener()}`;
      responses['connect (Relay images)'] = await post('connect', { capabilities: ['relay', 'relay.images'] }, relayAddress);
      server.broadcast('routes.changed', { addresses: [{ kind: 'lan', url: 'http://192.0.2.20:3170' }], relayEnabled: false });
      responses['events (routes.changed)'] = await post('events', { cursor: 0, waitMs: 0 }, relayAddress);
    }
    return responses;
  } finally {
    await server.close();
  }
}

export async function sampleResponses(root) {
  const load = (file) => import(pathToFileURL(join(root, file)).href);
  const [{ createIssues }, { createIssuesApi }, { createInboxApi }, { normalizeRecords }, { createNativeBoard }, { createChatHome }, { createNavigationStore }, { createNativeSettings }] = await Promise.all([
    load('host/assistant/issues/index.mjs'), load('host/assistant/issues/api.mjs'), load('host/assistant/inbox/api.mjs'), load('host/assistant/inbox/records.mjs'),
    load('host/native-board.mjs'), load('host/assistant/home/chat-home.mjs'), load('host/native-navigation.mjs'), load('host/native-settings.mjs'),
  ]);
  // The search page's request (added 2026-11-27): a plugin older than it has no such module, and then there is no case to record.
  const searching = await load('host/assistant/home/search.mjs').then((module) => module, () => null);
  const modelChoices = await load('host/assistant/issues/models.mjs').then((module) => module, () => null);
  const issues = createIssues({ file: ':memory:', now: () => NOW, sessionState: () => 'idle' });
  try {
    // `issueModels(dsh, params)` in the plugins of released apps; `createIssueModels(dsh)(params)` since 2026-12-11 (the default of a project is kept, not waited for).
    const dsh = {
      models: async () => ({
        default: { provider: 'claude', model: 'sonnet' },
        groups: [{ id: 'claude', models: [{ id: 'sonnet', name: 'Sonnet', reasoning: {
          efforts: [{ id: 'high', name: 'High' }], defaultEffort: 'high',
        } }] }],
      }),
    };
    const issueModels = modelChoices?.createIssueModels ? modelChoices.createIssueModels(dsh) : modelChoices ? (params) => modelChoices.issueModels(dsh, params) : undefined;
    const api = createIssuesApi({ issues, onModels: issueModels });
    const ask = (action, body) => api.execute(action, body);
    const collectors = () => ({ resolve: () => ({ outcome: 'success', collectors: [{ id: 'lark', name: '飞书', via: { id: 'lark-cli', via: 'lark' } }] }) });
    const inbox = createInboxApi({ issues, collectors, now: () => NOW, forward: async () => ({ outcome: 'success' }), fill: async () => ({ outcome: 'success', added: 0 }) });
    const home = createChatHome({
      file: ':memory:', issues: ask, assistant: () => ({ sessionId: 'assistant-session' }),
      activity: () => ({ sessionState: 'unread', unread: true, deepSleep: false, attention: { messageAt: NOW - 1000, preview: 'a reply', seq: 3 } }),
      warm: async () => {}, markUnread: async () => {}, acknowledge: async () => {}, now: () => NOW,
    });
    const search = searching?.createSearch({
      row: (issue) => issue, conversations: (row, options) => home.list('all', row, undefined, options),
      sessions: async () => ({ items: [{ sessionId: 'one', snippet: 'A line of the text' }], indexing: false }),
      inbox: (options) => inbox.search(options), tasks: async () => ({ outcome: 'success', tasks: [] }),
    });
    const board = createNativeBoard({
      issues: ask, inbox: (action, body) => inbox.execute(action, body),
      home: { list: (...args) => home.list(...args), pin: (...args) => home.pin(...args), read: (...args) => home.read(...args) }, search, fail,
      projects: { list: async () => ({ outcome: 'success', projects: [{ name: 'Dudu', path: '/project/dudu' }] }) },
    });
    const project = { name: 'Dudu', path: '/project/dudu' };
    const assigned = issues.add({ title: 'Assigned', brief: 'A description', project, agent: 'claude', session: 'dsh:one' }).issue;
    issues.add({ title: 'Waiting', project });
    issues.inbox.ingest('lark', normalizeRecords([{ id: 'r1', title: 'A record', text: 'Its text', from: 'Alice', url: 'https://mail.test/r1' }]).records);
    const record = (await board.dispatch('inbox.list', { tab: 'todo' })).items[0];

    const store = await createNavigationStore({ now: () => NOW });
    await store.ingest({ schemaVersion: 1, sidebar: [{ id: 'insight', title: '上下文洞察', order: 20 }, { id: 'fleet', title: '编队', order: 30 }], views: [], settings: [{ id: 'models', title: '模型', order: 10 }] });

    const data = {
      'issues/statuses': { outcome: 'success', counts: { todo: 2 }, statuses: [
        { id: 'backlog', type: 'backlog', category: 'backlog', name: null, color: '#95a2b3', description: '', isDefault: false, archived: false, position: 0 },
        { id: 'todo', type: 'todo', category: 'unstarted', name: null, color: '#a0a5ad', description: '', isDefault: true, archived: false, position: 1 },
        { id: 'in_progress', type: 'in_progress', category: 'started', name: null, color: '#f2c94c', description: 'Doing', isDefault: false, archived: false, position: 2, iconProgress: 0.5 },
        { id: 'done', type: 'done', category: 'completed', name: null, color: '#5e6ad2', description: '', isDefault: false, archived: false, position: 3 },
        { id: 'canceled', type: 'canceled', category: 'canceled', name: null, color: '#95a2b3', description: '', isDefault: false, archived: false, position: 4 },
      ] },
      'memory/records': { records: [{ id: 1, text: 'A thing remembered', file: 'MEMORY', since: '2026-11-09', status: 'active' }] },
      'memory/reviews': { reviews: [{ id: 1, at: NOW - 60_000, summary: { new: 1 } }] },
      'rules/get': { rules: { 'TRIAGE.md': 'Rules about impact', 'ASSIGN.md': null }, projectFolder: '/project/dudu' },
      'assistant/state': { projectFolder: '/project/dudu', isDefault: true, lastIssueTidy: { at: NOW - 3_600_000 } },
      'assistant/conversation-settings': { groups: [{ id: 'deepseek', name: 'DeepSeek', models: [{ id: 'v4', name: 'DeepSeek V4', reasoning: { efforts: [{ id: 'high', name: 'High' }], defaultEffort: 'high' } }] }],
        model: { provider: 'deepseek', model: 'v4', reasoningEffort: 'high' }, permissions: [{ value: 'full', name: 'Full access' }], settings: { permission: 'full' } },
      'assistant/settings': { settings: { deepSleep: true } },
      // The connectors page (added 2026-11-23, before the page's redesign): one of each kind and state an app draws.
      'connectors/catalog': { outcome: 'success', groups: [
        { id: 'here', items: [{ id: 'found-pencil', name: 'pencil', line: 'mcp-server-darwin-arm64', icon: 'pencil', how: 'local' }] },
        { id: 'dev', items: [{ id: 'gitlab', name: 'GitLab', line: '仓库、议题和合并请求', icon: 'gitlab', how: 'oauth' }] },
      ] },
      'connectors/list': { outcome: 'success', connectors: [
        { id: 'notion', name: 'Notion', icon: 'notion', kind: 'mcp', custom: false, busy: false, tools: 77, state: null, about: { kind: 'remote', host: 'mcp.notion.com', tools: 77 } },
        { id: 'github', name: 'GitHub', icon: 'github', kind: 'mcp', custom: false, busy: true, state: { status: 'waiting', code: 'ABCD-1234' }, about: { kind: 'remote', host: 'api.githubcopilot.com' } },
        { id: 'lark', name: '飞书', icon: 'lark', kind: 'prompt', custom: false, busy: false, state: { status: 'needs-login', command: 'lark-cli', login: 'lark-cli auth login', install: 'npm install -g @larksuite/cli' }, about: { kind: 'cli', command: 'lark-cli' } },
        { id: 'sentry', name: 'Sentry', icon: 'sentry', kind: 'mcp', custom: false, busy: false, state: { status: 'error', message: 'timeout' }, about: { kind: 'remote', host: 'mcp.sentry.dev' } },
        { id: 'qq', name: 'QQ 邮箱', icon: null, kind: 'prompt', custom: true, busy: false, text: '用 himalaya 命令行读邮件', state: null, about: { kind: 'sentence', text: '用 himalaya 命令行读邮件' } },
      ] },
    };
    const settings = createNativeSettings({ call: async (action) => ({ status: 200, body: data[action] ?? { outcome: 'success' } }) });
    const page = async (section, target) => (await settings.dispatch('settings.page', { section, ...(target ? { target } : {}) })).page;
    const { createNativeSessionActivity } = await load('host/native-session-activity.mjs');
    const activity = createNativeSessionActivity({
      fail, streamHandle: (stream) => stream,
      rowOf: async (id) => ({ sessionId: id, running: id === 'child' }),
      summaryOf: (row) => ({
        id: row.sessionId, title: row.title ?? row.sessionId, updatedAt: NOW,
        status: row.running ? 'running' : 'idle',
      }),
      remote: { call: async (method, { sessionId }) => {
        if (method !== 'session/projections') fail('UNSUPPORTED');
        return { values: sessionId === 'parent' ? {
          subagentCatalog: [{ id: 'child', mode: 'one-shot', label: 'Check', activity: 'running' }],
          agentTeam: { enabled: true, tasks: [
            { id: 'task', subject: 'Check', description: 'Check the results', status: 'in_progress',
              ownerId: 'child', ready: true },
          ] },
        } : { subagentTiming: { settledMs: 1000, active: { since: NOW - 2000, through: NOW - 1000 } } } };
      } },
    });

    const forwardContext = { client: { capabilities: ['inbox.forward-note'] } };
    const forwardTargets = await board.dispatch('issue.pick', { withSession: true }, forwardContext);
    const boardList = await board.dispatch('board.list', { layout: 'chat', tab: 'all', filterData: true });
    const boardSyncModule = await load('host/native-board-sync.mjs').catch(() => null);
    const boardSyncCases = {};
    if (boardSyncModule) {
      const connection = { client: { capabilities: [boardSyncModule.BOARD_SYNC] } };
      let projection = boardList;
      const sync = boardSyncModule.createNativeBoardSync(() => projection);
      const snapshot = await sync.read(connection);
      boardSyncCases['board.list (sync snapshot)'] = snapshot;
      boardSyncCases['board.list (sync unchanged)'] = await sync.read(connection, snapshot.syncCursor);
      boardSyncCases['inbox.list (summary)'] = await board.dispatch('inbox.list', { tab: 'todo', summary: true }, connection);
      projection = { ...boardList, conversations: boardList.conversations.map((row) =>
        row.id === 'assistant' ? { ...row, preview: 'a later reply' } : row) };
      sync.changed();
      boardSyncCases['events (board replay)'] = { cursor: 0, events: [], board: await sync.poll(connection, snapshot.syncCursor) };
      boardSyncCases['events (board reset)'] = { cursor: 0, events: [], board: await sync.poll(connection, 'expired') };
      if (boardSyncModule.BOARD_FIELDS) {
        const compact = { client: { capabilities: [boardSyncModule.BOARD_SYNC, boardSyncModule.BOARD_FIELDS] } };
        boardSyncCases['board.list (compact snapshot)'] = await sync.read(compact);
        boardSyncCases['events (board field changes)'] = { cursor: 0, events: [], board: await sync.poll(compact, snapshot.syncCursor) };
      }
      if (boardSyncModule.BOARD_MESSAGES) {
        const viewer = { client: { capabilities: [boardSyncModule.BOARD_SYNC, boardSyncModule.BOARD_MESSAGES] } };
        const withMessages = boardSyncModule.createNativeBoardSync(() => ({
          ...boardList, conversations: boardList.conversations.map((row) => row.id === 'assistant' ? {
            ...row, previewSeq: 3, readSeq: 3, messageRead: { through: 2, manual: false, kind: 'message' },
          } : row),
        }), { readMessage: (_sessionId, seq) => ({ id: 'reply', type: 'assistant', seq, time: NOW, text: 'a reply' }) });
        boardSyncCases['board.list (message records)'] = await withMessages.read(viewer);
      }
    }
    return {
      ...await sampleVideoReply(load, root),
      ...await sampleNativeHTTP(load),
      'session.team': await activity.dispatch('session.team', { id: 'parent' }),
      'board.list (the chat list)': boardList,
      ...boardSyncCases,
      'issue.get': await board.dispatch('issue.get', { id: assigned.id }),
      ...(modelChoices ? {
        'issue.options (model selection)': await board.dispatch('issue.options', {}, { client: { capabilities: ['issues.models'] } }),
        'issue.models': await board.dispatch('issue.models', { agent: 'claude', project }),
      } : {}),
      'inbox.list': await board.dispatch('inbox.list', { tab: 'todo' }),
      'inbox.get': await board.dispatch('inbox.get', { id: record.id }),
      'issue.pick (forwarding)': forwardTargets,
      ...(forwardTargets.forwardNote ? { 'inbox.forward': await board.dispatch('inbox.forward', {
        ids: [record.id], issue: assigned.id, note: 'Please review this.',
      }, forwardContext) } : {}),
      ...(search ? { 'search.query': await board.dispatch('search.query', { q: 'record' }) } : {}),
      'navigation.get': store.get(),
      'settings.page (general)': await page('general'),
      'settings.page (statuses)': await page('statuses'),
      'settings.page (status form)': await page('statuses', 'edit:todo'),
      'settings.page (memory)': await page('memory'),
      'settings.page (rules)': await page('rules'),
      'settings.page (connectors)': await page('connectors'),
      'settings.page (connector)': await page('connectors', 'connector:notion'),
      'settings.data (connectors)': await settings.dispatch('settings.data', { section: 'connectors' }).catch(() => null),
      'settings.data (connector)': await settings.dispatch('settings.data', { section: 'connectors', target: 'connector:notion' }).catch(() => null),
    };
  } finally { issues.close(); }
}
