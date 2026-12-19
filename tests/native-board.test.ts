// The board and the Collector as the phone asks for them (host/native-board.mjs), over the real issues store and the real inbox API: the rows are plain and small, a record
// made into an issue is linked to it, the owner's marks work in bulk, and a badly formed request is refused the way the bridge refuses it.
import assert from 'node:assert/strict';
import { applyListDelta } from '../host/native-list-delta.mjs';
import { test } from 'node:test';
import { createInboxApi } from '../host/assistant/inbox/api.mjs';
import { normalizeRecords } from '../host/assistant/inbox/records.mjs';
import { createIssues } from '../host/assistant/issues/index.mjs';
import { createIssuesApi } from '../host/assistant/issues/api.mjs';
import { createIssueAttachmentApi } from '../host/assistant/issues/attachments.mjs';
import { NATIVE_METHODS, createNativeBridge } from '../host/native-bridge.mjs';
import { createNativeBoard, NATIVE_BOARD_METHODS } from '../host/native-board.mjs';

const NOW = new Date(2026, 10, 7, 12).getTime();
const fail = (code: string) => { throw Object.assign(new Error(code), { code }); };
const raw = (id: string, extra: any = {}) => ({ id, title: `来信 ${id}`, text: `${id} 的原文`, from: 'Alice', url: `https://mail.test/${id}`, ...extra });

function world(t: any, { onResume, onAssign, onDelete, onForward, projects, sessionState, attachments }: {
  onResume?: (issue: any) => unknown; onAssign?: (issue: any) => unknown; onDelete?: (issue: any) => unknown;
  onForward?: (issue: number, text: string, origin: { sourceRecords: number[] }) => unknown;
  projects?: any; sessionState?: (key: string) => string | null; attachments?: any;
} = {}) {
  const issues = createIssues({ file: ':memory:', now: () => NOW, sessionState });
  t.after(() => issues.close());
  const api = createIssuesApi({ issues, onResume, onAssign, onDelete });
  const via = new Map([['lark', { id: 'lark-cli', via: 'lark' }]]);
  const collectors = () => ({ resolve: () => ({ outcome: 'success', collectors: [{ id: 'lark', name: '飞书', via: via.get('lark') }, { id: 'mail', name: '邮箱', via: null }] }) });
  const inbox = createInboxApi({ issues, collectors, now: () => NOW, forward: onForward ?? (async () => ({ outcome: 'success' })), fill: async () => ({ outcome: 'success', added: 0 }) });
  // DSH's attachment store is the one thing a test fakes: the plugin gives the board these three (host/dudu-plugin/index.mjs).
  const issueAttachments = createIssueAttachmentApi({ issues, attachments: () => attachments });
  const pictures = { available: () => issueAttachments.available(), save: (images: any[]) => issueAttachments.saveImages(images), stage: (id: number, refs: any[]) => issueAttachments.stage(id, refs) };
  const board = createNativeBoard({ issues: (action: string, body: any) => api.execute(action, body), inbox: (action: string, body: any) => inbox.execute(action, body), projects, pictures, fail });
  const ingest = (connector: string, list: any[]) => issues.inbox.ingest(connector, normalizeRecords(list).records).added;
  const call = (method: string, params: any = {}, context?: { client: { capabilities: string[] } }) => board.dispatch(method, params, context);
  return { issues, api, inbox, call, ingest };
}

const GROUPS = (answer: any) => Object.fromEntries(answer.groups.map((group: any) => [group.key, group.items.map((item: any) => item.title)]));

test('the phone can ask for every one of these methods, and the bridge knows them', () => {
  for (const method of NATIVE_BOARD_METHODS) assert.ok(NATIVE_METHODS.includes(method), method);
  assert.deepEqual([...NATIVE_BOARD_METHODS], [
    'board.list', 'board.pin', 'board.read', 'issue.get', 'issue.delete', 'issue.update', 'issue.assign', 'issue.open', 'issue.pick', 'issue.options', 'issue.models', 'issue.parents', 'issue.project.create', 'issue.label.create', 'issue.create',
    'inbox.list', 'inbox.get', 'inbox.read', 'inbox.mark', 'inbox.share', 'inbox.complete', 'inbox.forward',
    'search.query',
  ]);
});

test('the native board reads the computer color with its ordinary list request, without a separate sync command', async () => {
  let color = '#6486b8';
  let reads = 0;
  const bridge = createNativeBridge({
    rpc: { async call() { return {}; }, async open() { throw new Error('no streams'); } } as any,
    board: {
      getNeedsYouColor: () => color,
      issues: (action: string) => {
        assert.equal(action, 'list');
        reads++;
        return { outcome: 'success', groups: [], total: 0 };
      },
    },
  });
  const connection = { authenticated: true, deviceId: 'd', closed: false } as any;
  assert.equal((await bridge.dispatch('board.list', {}, connection) as any).needsYouColor, color);
  color = '#007aff';
  assert.equal((await bridge.dispatch('board.list', {}, connection) as any).needsYouColor, color);
  assert.equal(reads, 2);
});

test('a phone that declared board.version is told the version of the board and is not sent the same board twice; any other phone is answered as before', async () => {
  let color = '#6486b8';
  const bridge = createNativeBridge({
    rpc: { async call() { return {}; }, async open() { throw new Error('no streams'); } } as any,
    board: { getNeedsYouColor: () => color, issues: () => ({ outcome: 'success', groups: [], total: 0 }) },
  });
  const modern = { authenticated: true, deviceId: 'd', closed: false, client: { platform: 'ios', capabilities: ['board.version'] } } as any;
  const baseline = { authenticated: true, deviceId: 'old', closed: false } as any;

  const first: any = await bridge.dispatch('board.list', {}, modern);
  assert.match(first.version, /^[0-9a-f]{16}$/);
  const { version, ...board } = first;
  // A phone that declared nothing (App Store build 143) gets the board as it always was, with no new field, whatever it sends.
  const plain: any = await bridge.dispatch('board.list', { known: version }, baseline);
  assert.deepEqual(plain, board);
  assert.equal(Object.hasOwn(plain, 'version'), false);
  // The same board, with its version sent back: only that nothing changed. A version the computer does not have, or no version, gets the board again.
  assert.deepEqual(await bridge.dispatch('board.list', { known: version }, modern), { unchanged: true, version });
  assert.deepEqual(await bridge.dispatch('board.list', { known: '0000000000000000' }, modern), first);
  assert.deepEqual(await bridge.dispatch('board.list', { known: 7 as any }, modern), first);
  // A board that changed has another version, and is sent whole.
  color = '#007aff';
  const changed: any = await bridge.dispatch('board.list', { known: version }, modern);
  assert.notEqual(changed.version, version);
  assert.equal(changed.unchanged, undefined);
  assert.equal(changed.needsYouColor, '#007aff');
});

test('a phone that declared board.delta and holds a remembered version is sent only the conversations that changed since; any other phone is sent the board', async () => {
  let rows: any[] = [
    { id: 'issue:1', receivedAt: 5, title: '甲', preview: '一', unread: false },
    { id: 'issue:2', receivedAt: 4, title: '乙', preview: '二', unread: false },
    { id: 'assistant', receivedAt: 3, title: '嘟嘟', preview: '', unread: false },
  ];
  let unread = 0;
  const bridge = createNativeBridge({
    rpc: { async call() { return {}; }, async open() { throw new Error('no streams'); } } as any,
    board: {
      getNeedsYouColor: () => '#6486b8', issues: () => ({ outcome: 'success', groups: [], total: 0 }),
      home: { list: async () => ({ outcome: 'success', tab: 'all', conversations: rows, unreadCount: unread, pins: ['assistant'] }) } as any,
    },
  });
  const phone = (...capabilities: string[]) => ({ authenticated: true, deviceId: 'd', closed: false, client: { platform: 'ios', capabilities: ['board.version', ...capabilities] } }) as any;
  const ask = (known: string | undefined, ...capabilities: string[]) => bridge.dispatch('board.list', { tab: 'all', layout: 'chat', ...(known ? { known } : {}) }, phone(...capabilities)) as Promise<any>;

  const first = await ask(undefined, 'board.delta');
  assert.equal(first.conversations.length, 3);
  // 乙 got a message (and goes to the top, unread), and a conversation is new.
  unread = 1;
  rows = [{ ...rows[1], receivedAt: 9, preview: '新消息', unread: true }, rows[0], rows[2], { id: 'issue:3', receivedAt: 1, title: '丙', preview: '', unread: false }];
  const delta = await ask(first.version, 'board.delta');
  assert.equal(delta.conversations, undefined, 'the board itself is not sent again');
  assert.equal(delta.delta.base, first.version);
  assert.deepEqual(delta.delta.upserts.map((item: any) => [item.row.id, item.after]), [['issue:2', null], ['issue:3', 'assistant']]);
  assert.deepEqual(delta.delta.removed, []);
  // What is small comes as it is, and what the phone holds after applying the delta is the board.
  assert.equal(delta.unreadCount, 1);
  assert.deepEqual(delta.pins, ['assistant']);
  assert.deepEqual(applyListDelta(first.conversations, delta.delta), rows);
  // A phone that did not declare it, and one that holds a version the computer does not remember, are sent the board.
  assert.deepEqual((await ask(first.version) as any).conversations, rows);
  assert.deepEqual((await ask('0000000000000000', 'board.delta') as any).conversations, rows);
  // The version the delta came with is the board's, so the phone's next question is answered `unchanged`.
  assert.deepEqual(await ask(delta.version, 'board.delta'), { unchanged: true, version: delta.version });
});

test('phone issue deletion uses the current preview and session cleanup, preserving the issue on stale tokens or cleanup failure', async (t) => {
  let cleanupFails = true;
  const cleaned: number[] = [];
  const { issues, call } = world(t, { onDelete: (issue: any) => {
    if (cleanupFails) throw new Error('archive unavailable');
    cleaned.push(issue.id);
  } });
  const issue = issues.add({ title: '删除指定事项', brief: '不发给手机的正文', session: 'dsh:delete-me' }).issue;
  const preview: any = await call('issue.delete', { id: issue.id });
  assert.equal(preview.preview, true);
  assert.equal(preview.issue.id, issue.id);
  assert.equal(preview.issue.description, undefined);
  assert.deepEqual(cleaned, []);
  for (const params of [{ id: 0 }, { id: issue.id, token: true }, { id: issue.id, token: '' }]) {
    await assert.rejects(call('issue.delete', params), { code: 'BAD_REQUEST' });
  }
  issues.update(issue.id, { priority: 'high' });
  assert.equal((await call('issue.delete', { id: issue.id, token: preview.token }) as any).outcome, 'needs_clarification');
  const current: any = await call('issue.delete', { id: issue.id });
  assert.equal((await call('issue.delete', { id: issue.id, token: current.token }) as any).code, 'session_cleanup_failed');
  assert.equal(issues.get(issue.id).issue.status, 'todo');
  cleanupFails = false;
  assert.deepEqual(await call('issue.delete', { id: issue.id, token: current.token }), { outcome: 'success', forgotten: true, id: issue.id });
  assert.deepEqual(cleaned, [issue.id]);
  assert.equal(issues.counts().total, 0);
});

test('the board: the issues of a tab grouped by what their agent is doing, each row small and plain, with the session the phone can open', async (t) => {
  const { issues, call } = world(t, { sessionState: (key) => key === 'dsh:s2' ? 'unread' : 'idle' });
  const working = issues.add({ title: '写 skills', project: { name: 'ai', path: '/p/ai' }, agent: 'codex', session: 'dsh:s1', priority: 'high', dueAt: NOW + 86_400_000, brief: '很长的描述' }, { actor: 'owner' }).issue;
  const asking = issues.add({ title: '漏洞', project: { name: 'hs', path: '/p/hs' }, agent: 'claude', session: 'dsh:s2' }, { actor: 'owner' }).issue;
  issues.add({ title: '还没分配' }, { actor: 'owner' });
  issues.add({ title: '待规划的', status: 'backlog' }, { actor: 'owner' });

  const answer: any = await call('board.list', { tab: 'active' });
  assert.equal(answer.outcome, 'success');
  assert.deepEqual(GROUPS(answer), { unread: ['漏洞'], idle: ['写 skills'], unassigned: ['还没分配'] });
  const row = answer.groups.find((group: any) => group.key === 'idle').items[0];
  assert.deepEqual(Object.keys(row).sort(), ['agent', 'sessionState', 'dueAt', 'id', 'priority', 'project', 'ref', 'sessionId', 'status', 'statusType', 'title', 'updatedAt'].sort());
  assert.equal(row.sessionId, 's1');
  assert.equal(row.project, 'ai');
  assert.equal(JSON.stringify(answer).includes('很长的描述'), false, 'no description on a row');
  assert.equal(answer.groups.find((group: any) => group.key === 'unassigned').items[0].sessionId, undefined);

  assert.deepEqual(GROUPS(await call('board.list', { tab: 'backlog' })), { unassigned: ['待规划的'] });
  const all: any = await call('board.list', { tab: 'all' });
  assert.equal(all.total, 4);
});

test('a group has pages: the next page of one group, by its cursor', async (t) => {
  const { issues, call } = world(t);
  for (let n = 0; n < 60; n++) issues.add({ title: `事项 ${n}` }, { actor: 'owner' });
  const first: any = await call('board.list', { tab: 'active' });
  const group = first.groups.find((item: any) => item.key === 'unassigned');
  assert.equal(group.items.length, 50);
  assert.equal(group.count, 60);
  assert.ok(group.nextCursor);
  const next: any = await call('board.list', { tab: 'active', groupKey: 'unassigned', cursor: group.nextCursor });
  assert.equal(next.groups.length, 1);
  assert.equal(next.groups[0].items.length, 10);
  assert.equal(next.groups[0].nextCursor, null);
  const seen = new Set([...group.items, ...next.groups[0].items].map((item: any) => item.id));
  assert.equal(seen.size, 60, 'no row twice');
  await assert.rejects(call('board.list', { tab: 'active', groupKey: 'nowhere', cursor: 'x' }), { code: 'BAD_REQUEST' });
  await assert.rejects(call('board.list', { tab: 'wishes' }), { code: 'BAD_REQUEST' });
});

test('one issue with its description, and opening it brings back the session it holds', async (t) => {
  const resumed: number[] = [];
  const { issues, call } = world(t, { onResume: (issue: any) => { resumed.push(issue.id); return { outcome: 'success' }; } });
  const issue = issues.add({ title: '读资料', brief: '先读第一章', project: { name: 'ai', path: '/p/ai' }, agent: 'claude', session: 'dsh:abc' }, { actor: 'owner' }).issue;
  const bare = issues.add({ title: '没有会话' }, { actor: 'owner' }).issue;
  const got: any = await call('issue.get', { id: issue.id });
  assert.equal(got.issue.description, '先读第一章');
  assert.equal(got.issue.hasSession, true);
  assert.equal((await call('issue.get', { id: bare.id }) as any).issue.hasSession, false);
  assert.notEqual((await call('issue.get', { id: 9999 }) as any).outcome, 'success', 'there is no such issue');

  assert.deepEqual(await call('issue.open', { id: issue.id }), { outcome: 'success', sessionId: 'abc' });
  assert.deepEqual(resumed, [issue.id], 'it was put back in DSH\'s sidebar');
  assert.deepEqual(await call('issue.open', { id: bare.id }), { outcome: 'success', sessionId: null });
  await assert.rejects(call('issue.open', { id: 'one' }), { code: 'BAD_REQUEST' });
});

test('phone issue rows retain parent titles and completion counts; detail alone returns plain child rows', async (t) => {
  const { issues, call } = world(t);
  const parent = issues.add({ title: 'desktop 插件', brief: '父事项完整描述' }).issue;
  const child = issues.add({ title: '子事项自己的标题', parent: parent.id, brief: '子事项完整描述', session: 'dsh:child' }).issue;
  const finished = issues.add({ title: '已完成的子事项', parent: parent.id, status: 'done' }).issue;
  const canceled = issues.add({ title: '取消的子事项', parent: parent.id, status: 'canceled' }).issue;
  const list: any = await call('board.list', { tab: 'all' });
  const rows = list.groups.flatMap((group: any) => group.items);
  const parentRow = rows.find((item: any) => item.id === parent.id);
  const childRow = rows.find((item: any) => item.id === child.id);
  assert.deepEqual(parentRow.subIssues, { total: 2, done: 1 }, 'a canceled sub-issue does not occupy the count');
  assert.equal(parentRow.children, undefined, 'no child list or descriptions in homepage rows');
  assert.equal(childRow.title, child.title, 'the original title is never overwritten by a joined presentation title');
  assert.deepEqual(childRow.parent, {
    id: parent.id, ref: parent.ref, title: parent.title, status: parent.status, statusType: parent.statusType,
  });
  assert.equal(JSON.stringify(list).includes('完整描述'), false);
  const full: any = await call('issue.get', { id: parent.id });
  assert.deepEqual(full.issue.children.map((item: any) => item.id), [child.id, finished.id, canceled.id], 'the full list still shows a canceled sub-issue, only the count skips it');
  assert.equal(full.issue.children[0].sessionId, 'child');
  assert.equal(full.issue.children[0].description, undefined);
  issues.update(parent.id, { title: '新的父事项标题' });
  issues.update(child.id, { status: 'done' });
  const updated: any = await call('issue.get', { id: parent.id });
  assert.deepEqual(updated.issue.subIssues, { total: 2, done: 2 });
  assert.equal(updated.issue.children[0].parent.title, '新的父事项标题');
});

test('phone quick actions persist Desktop properties and detail metadata, including unchanged choices', async (t) => {
  const { issues, call } = world(t);
  const issue = issues.add({ title: '继续调研', brief: '保留现有描述' }, { actor: 'owner' }).issue;
  const custom = issues.statusAdd({ name: '调研', category: 'backlog', color: '#123456' }).status;
  const label = issues.labelAdd({ name: '手机', color: 'teal' }).label;
  const project = { name: 'Dudu', path: '/p/dudu' };
  const patch = { status: custom.id, priority: 'high', dueAt: NOW + 86_400_000, labels: [label.id, label.id], project };
  const changed: any = await call('issue.update', { id: issue.id, patch });
  assert.equal(changed.outcome, 'success');
  assert.deepEqual(
    [changed.issue.status, changed.issue.statusType, changed.issue.priority, changed.issue.dueAt, changed.issue.labels, changed.issue.projectInfo],
    [custom.id, 'backlog', 'high', patch.dueAt, [label], project],
  );
  assert.equal(changed.issue.description, '保留现有描述');
  const { children, ...metadata } = (await call('issue.get', { id: issue.id }) as any).issue;
  assert.deepEqual(children, []);
  assert.deepEqual(metadata, changed.issue);
  assert.deepEqual((await call('issue.update', { id: issue.id, patch }) as any).issue, changed.issue, 'an unchanged choice is a successful save');
  const child: any = await call('issue.create', { title: '下一步', parent: issue.id, project });
  assert.equal(issues.get(child.issue.id).issue.parent.id, issue.id);
  assert.deepEqual(issues.get(child.issue.id).issue.project, project);
  const cleared: any = await call('issue.update', { id: issue.id, patch: { labels: [], dueAt: null, project: null } });
  assert.equal(cleared.outcome, 'success');
  assert.deepEqual([cleared.issue.labels, cleared.issue.projectInfo, cleared.issue.dueAt], [[], null, undefined]);
});

test('phone quick actions keep assignment and working-state locks without moving the manual workflow', async (t) => {
  const assigned: number[] = [];
  let state = 'unread';
  const { issues, call } = world(t, { onAssign: (issue: any) => { assigned.push(issue.id); }, sessionState: () => state });
  const issue = issues.add({ title: '先探索', status: 'backlog' }, { actor: 'owner' }).issue;
  const project = { name: 'Dudu', path: '/p/dudu' };
  await assert.rejects(call('issue.update', { id: issue.id, patch: { sessionState: 'idle' } }), { code: 'BAD_REQUEST' });
  assert.notEqual((await call('issue.assign', { id: issue.id, agent: 'codex', project: { name: 'relative', path: 'relative' } }) as any).outcome, 'success');
  assert.deepEqual(assigned, []);
  const result: any = await call('issue.assign', { id: issue.id, agent: 'codex', project, session: 'dsh:injected', actor: 'dudu' });
  assert.equal(result.outcome, 'success');
  assert.deepEqual([result.issue.agent, result.issue.projectInfo, result.issue.status, result.issue.sessionId], ['codex', project, 'backlog', undefined]);
  assert.deepEqual(assigned, [issue.id]);
  issues.update(issue.id, { session: 'dsh:real' }, { actor: 'owner' });
  assert.equal((await call('issue.assign', { id: issue.id, agent: 'codex', project }) as any).outcome, 'success');
  assert.deepEqual(assigned, [issue.id], 'resubmission must not start another session');
  assert.notEqual((await call('issue.assign', { id: issue.id, agent: 'claude', project }) as any).outcome, 'success');
  assert.notEqual((await call('issue.update', { id: issue.id, patch: { project: { name: 'Other', path: '/p/other' } } }) as any).outcome, 'success');
  assert.notEqual((await call('issue.update', { id: issue.id, patch: { project: null } }) as any).outcome, 'success');
  state = 'processing';
  await assert.rejects(call('issue.update', { id: issue.id, patch: { sessionState: 'idle' } }), { code: 'BAD_REQUEST' });
  state = 'unread';
  assert.deepEqual(GROUPS(await call('board.list', { tab: 'backlog' })), { unread: ['先探索'] });
});

test('phone quick actions reject unsafe or malformed patches without side effects', async (t) => {
  const { issues, call } = world(t);
  const issue = issues.add({ title: '原样保留', status: 'backlog' }, { actor: 'owner' }).issue;
  const before = issues.get(issue.id);
  for (const patch of [
    {}, [], null, { status: '' }, { priority: 'critical' }, { sessionState: 'working' }, { sessionState: 'done' },
    { dueAt: -1 }, { dueAt: 1.5 }, { labels: ['1'] }, { labels: Array(51).fill(1) },
    { project: [] }, { project: { name: 'x', path: 42 } }, { project: { name: ' ' } },
    { priority: 'high', session: 'dsh:injected' }, { actor: 'dudu' }, { agent: 'claude' }, { source: 'session' },
  ]) {
    await assert.rejects(call('issue.update', { id: issue.id, patch }), { code: 'BAD_REQUEST' });
  }
  for (const patch of [{ status: 'missing' }, { labels: [4242] }]) {
    assert.notEqual((await call('issue.update', { id: issue.id, patch }) as any).outcome, 'success');
  }
  for (const params of [{ id: 0, patch: { priority: 'high' } }, { id: '1', patch: { priority: 'high' } }]) {
    await assert.rejects(call('issue.update', params), { code: 'BAD_REQUEST' });
  }
  for (const params of [
    { id: issue.id, agent: 'codex' }, { id: issue.id, agent: 'other', project: { name: 'x', path: '/p/x' } },
    { id: issue.id, agent: 'claude', project: { name: 'x', path: '' } }, { id: -1, agent: 'codex', project: { name: 'x', path: '/p/x' } },
  ]) {
    await assert.rejects(call('issue.assign', params), { code: 'BAD_REQUEST' });
  }
  assert.deepEqual(issues.get(issue.id), before);
});

test('the open issues for sharing: the one touched last first, only those with a session when sharing to a session, nothing finished', async (t) => {
  const { issues, call } = world(t);
  const a = issues.add({ title: '甲', project: { name: 'ai', path: '/p/ai' }, agent: 'claude', session: 'dsh:a' }, { actor: 'owner' }).issue;
  issues.add({ title: '乙' }, { actor: 'owner' });
  const done = issues.add({ title: '丙' }, { actor: 'owner' }).issue;
  issues.complete(done.id, { outcome: 'ok', actor: 'owner' });
  const all: any = await call('issue.pick');
  assert.deepEqual(all.items.map((item: any) => item.title).sort(), ['乙', '甲']);
  const withSession: any = await call('issue.pick', { withSession: true });
  assert.deepEqual(withSession.items.map((item: any) => item.id), [a.id]);
});

test('a new issue from the phone has a title and may have a description; one made of a record is marked with its source and the record is linked to it', async (t) => {
  const { issues, call, ingest } = world(t);
  const made: any = await call('issue.create', { title: '  回电话  ', description: '周五前' });
  assert.equal(made.outcome, 'success');
  assert.equal(made.issue.title, '回电话');
  assert.equal(issues.get(made.issue.id).issue.brief, '周五前');
  await assert.rejects(call('issue.create', { title: '   ' }), { code: 'BAD_REQUEST' });
  await assert.rejects(call('issue.create', { title: 'x', description: 5 }), { code: 'BAD_REQUEST' });

  const [record] = ingest('lark', [raw('a', { title: '补两张票据' })]);
  const fromRecord: any = await call('issue.create', { title: '补两张票据', record: record.id });
  assert.equal(fromRecord.outcome, 'success');
  const stored = issues.get(fromRecord.issue.id).issue;
  assert.equal(stored.source, 'connector');
  assert.equal(stored.sourceRef, 'lark:a');
  const handled: any = await call('inbox.list', { tab: 'done' });
  assert.deepEqual(handled.items.map((card: any) => card.title), ['补两张票据']);
  assert.equal(handled.items[0].issue.id, fromRecord.issue.id);
  assert.equal((await call('issue.create', { title: 'x', record: 4242 }) as any).outcome, 'needs_clarification');
});

test('a new issue from the phone may bring pictures: kept before the issue exists, shown by its first note, and one that cannot be kept leaves no issue', async (t) => {
  const kept: string[] = [];
  const store = { imageLimits: { maxImageBytes: 100 }, saveImage: async ({ data, mediaType, name }: any) => { kept.push(name); return { attachmentId: `a${kept.length}`, bytes: data.length, mediaType, name }; } };
  const projects = { list: () => ({ outcome: 'success', projects: [] }) };
  const assigned: number[] = [];
  const { issues, call } = world(t, { attachments: store, projects, onAssign: (issue: any) => {
    assigned.push(issue.id);
    assert.equal(issues.initialAttachments(issue.id).items.length, 2, 'pictures are committed before the first session starts');
  } });
  const picture = (name: string, size = 10) => ({ name, mimeType: 'image/jpeg', dataBase64: Buffer.alloc(size, 7).toString('base64') });
  const count = () => (issues.list({ tab: 'all', limit: 100 }) as any).items.length;
  assert.equal(((await call('issue.options')) as any).attachments, true);

  const made: any = await call('issue.create', { title: '带图', project: { name: 'docs', path: '/work/docs' }, agent: 'claude', attachments: [picture('a.jpg'), picture('b.jpg', 50)] });
  assert.equal(made.outcome, 'success');
  assert.equal(made.attachmentsFailed, undefined);
  assert.deepEqual(kept, ['a.jpg', 'b.jpg']);
  assert.deepEqual(assigned, [made.issue.id]);
  assert.equal(issues.get(made.issue.id).issue.agent, 'claude');
  const note = (issues.get(made.issue.id, { logLimit: 10 }) as any).log.find((entry: any) => entry.kind === 'note');
  assert.equal(note.text, '');
  assert.equal(note.data.attachments.length, 2);
  for (const { id } of note.data.attachments) assert.equal(issues.attachment(made.issue.id, id).item.type, 'image');

  // A picture DSH will not keep (its own limit), or one that is not a picture, is refused with the whole request: no issue is made and the phone still has its draft.
  const before = count();
  await assert.rejects(call('issue.create', { title: '太大', attachments: [picture('big.jpg', 500)] }), { code: 'INVALID_ATTACHMENT' });
  for (const attachments of [[{ ...picture('x.txt'), mimeType: 'text/plain' }], [{ mimeType: 'image/png', dataBase64: 'not base64!' }], 'x', [5]]) {
    await assert.rejects(call('issue.create', { title: '坏的', attachments }), { code: 'INVALID_ATTACHMENT' });
  }
  assert.equal(count(), before);

  // Without a store in DSH the phone is not offered pictures, and asking for them anyway is refused.
  const plain = world(t, { projects });
  assert.equal(((await plain.call('issue.options')) as any).attachments, undefined);
  await assert.rejects(plain.call('issue.create', { title: '无处可存', attachments: [picture('a.jpg')] }), { code: 'UPSTREAM_UNAVAILABLE' });
});

test('phone creation reads the real default and custom statuses and saves Desktop values without moving the workflow when assigning', async (t) => {
  const assigned: number[] = [];
  const project = { name: 'Dudu', path: '/p/dudu' };
  const { issues, call, ingest } = world(t, {
    projects: { list: () => ({ outcome: 'success', projects: [{ id: 'w1', ...project }] }) },
    onAssign: (issue: any) => { assigned.push(issue.id); },
  });
  const custom = issues.statusAdd({ name: '调研', category: 'backlog', color: '#123456' }).status;
  issues.statusUpdate(custom.id, { isDefault: true });
  const quarter = issues.statusAdd({ name: '实施', category: 'started', color: '#f2994a', iconProgress: 0.25 }).status;
  const label: any = await call('issue.label.create', { name: '手机', color: 'teal' });
  assert.equal(label.outcome, 'success');
  const parent = issues.add({ title: '原生 App', status: 'done' }, { actor: 'owner' }).issue;
  const options: any = await call('issue.options');
  assert.equal(options.statuses.find((entry: any) => entry.isDefault).id, custom.id);
  assert.equal(options.statuses.find((entry: any) => entry.id === custom.id).color, '#123456');
  assert.deepEqual(options.statuses.find((entry: any) => entry.id === quarter.id), {
    id: quarter.id, type: 'in_progress', name: '实施', color: '#f2994a', iconProgress: 0.25, isDefault: false,
  });
  assert.deepEqual(options.projects, [project]);
  assert.deepEqual(options.labels, [label.label]);
  const [record] = ingest('lark', [raw('draft')]);
  const fields = { title: '选择模型', description: '保留来源', project, agent: 'claude', priority: 'high', labels: [label.label.id], parent: parent.id, dueAt: NOW + 86_400_000, record: record.id };
  const made: any = await call('issue.create', fields);
  assert.equal(made.outcome, 'success');
  const stored = issues.get(made.issue.id).issue;
  assert.equal(stored.status, custom.id, 'an omitted status uses the configured new-issue default');
  assert.deepEqual([stored.project, stored.agent, stored.priority, stored.labels, stored.parent.id, stored.dueAt],
    [project, 'claude', 'high', [label.label], parent.id, fields.dueAt]);
  assert.deepEqual([stored.source, stored.sourceRef], ['connector', 'lark:draft']);
  assert.deepEqual(assigned, [made.issue.id], 'the existing Desktop assignment hook runs');
  assert.equal((await call('inbox.list', { tab: 'done' }) as any).items[0].issue.id, made.issue.id);
  const manual: any = await call('issue.create', { ...fields, record: undefined, status: 'backlog', agent: 'codex' });
  assert.equal(manual.issue.status, 'backlog', 'an explicit workflow selection also survives assignment');

  const recent: any = await call('issue.parents');
  assert.ok(recent.items.some((item: any) => item.id === parent.id), 'finished issues can be parents, as on Desktop');
  assert.deepEqual((await call('issue.parents', { q: parent.ref ?? `#${parent.id}` }) as any).items.map((item: any) => item.id), [parent.id]);
});

test('invalid creation choices have no issue, assignment or collector side effects, and cannot inject a session or source', async (t) => {
  let assigned = 0;
  const { issues, call, ingest } = world(t, { onAssign: () => { assigned++; } });
  const [record] = ingest('mail', [raw('safe')]);
  for (const choice of [
    { status: '' }, { priority: 'critical' }, { project: [] }, { project: { name: 'x', path: 42 } },
    { agent: 'some-process' }, { labels: ['1'] }, { labels: Array(51).fill(1) }, { dueAt: -1 }, { dueAt: 1.5 }, { parent: '1' },
  ]) {
    await assert.rejects(call('issue.create', { title: 'x', record: record.id, ...choice }), { code: 'BAD_REQUEST' });
  }
  for (const choice of [{ agent: 'claude' }, { status: 'gone' }, { labels: [4242] }, { parent: 4242 }]) {
    assert.notEqual((await call('issue.create', { title: 'x', record: record.id, ...choice }) as any).outcome, 'success');
  }
  assert.equal(issues.list({ tab: 'all' }).total, 0);
  assert.equal(assigned, 0);
  assert.equal((await call('inbox.list', { tab: 'todo' }) as any).items.length, 1);
  const made: any = await call('issue.create', { title: 'owner', session: 'dsh:injected', source: 'session', actor: 'dudu' });
  const stored = issues.get(made.issue.id).issue;
  assert.equal(stored.session, null);
  assert.equal(stored.source, 'owner');
});

test('the native bridge wires only explicit project creation, stripping unrelated commands', async () => {
  const seen: any[] = [];
  const bridge = createNativeBridge({
    rpc: { async call() { throw new Error('not a DSH RPC'); }, async open() { throw new Error('no streams'); } } as any,
    board: {
      projects: {
        list: () => ({ outcome: 'success', projects: [] }),
        create: (body: any) => { seen.push(body); return { outcome: 'success', project: { id: 'w', name: 'Work', path: '/work' } }; },
      },
    },
  });
  const params = { name: 'Work', path: '/work', createDirectory: true, deleteDirectory: true, action: 'delete' };
  const owner = { authenticated: true, deviceId: 'owner', closed: false } as any;
  assert.deepEqual(await bridge.dispatch('issue.project.create', params, owner), { outcome: 'success', project: { name: 'Work', path: '/work' } });
  assert.deepEqual(seen, [{ name: 'Work', path: '/work', createDirectory: true }]);
  await assert.rejects(bridge.dispatch('issue.project.create', { path: '/work', createDirectory: 'yes' }, owner), { code: 'BAD_REQUEST' });
  assert.equal(seen.length, 1);
});

test('a phone that declared inbox.version is not sent the same page of a tab twice; any other phone gets the page as always', async (t) => {
  const { call, ingest, inbox } = world(t);
  ingest('lark', [raw('l1', { title: '飞书来的', from: 'Finance' })]);
  const modern = { client: { capabilities: ['inbox.version'] } };

  // An app that declared nothing gets the page, whatever it sends.
  const plain: any = await call('inbox.list', { tab: 'todo', known: 'whatever' });
  assert.equal(plain.outcome, 'success');
  assert.equal(plain.version, undefined);
  // The first answer carries its version; sent back as `known`, the same page is answered "unchanged" and nothing else.
  const first: any = await call('inbox.list', { tab: 'todo' }, modern);
  assert.match(first.version, /^[0-9a-f]{16}$/);
  assert.equal(first.items.length, 1);
  assert.deepEqual(await call('inbox.list', { tab: 'todo', known: first.version }, modern), { unchanged: true, version: first.version });
  // The other tab is another page with another version; a version of one tab is not "unchanged" for the other.
  const done: any = await call('inbox.list', { tab: 'done' }, modern);
  assert.notEqual(done.version, first.version);
  assert.deepEqual(await call('inbox.list', { tab: 'done', known: first.version }, modern), done);
  // A record that arrives changes the page, so the old version gets the new page and its new version.
  ingest('mail', [raw('m1', { title: '邮箱来的' })]);
  const next: any = await call('inbox.list', { tab: 'todo', known: first.version }, modern);
  assert.equal(next.items.length, 2);
  assert.notEqual(next.version, first.version);
  void inbox;
});

test('the Collector: the cards of a tab with the connector\'s icon, a total, a cursor; one record in full with the draft of an issue; a filter by collector', async (t) => {
  const { call, ingest } = world(t);
  ingest('lark', [raw('l1', { title: '飞书来的', from: 'Finance' })]);
  ingest('mail', [raw('m1', { title: '邮箱来的' })]);
  const todo: any = await call('inbox.list', { tab: 'todo' });
  const badge = await call('inbox.list', { tab: 'todo', summary: true }, { client: { capabilities: ['board.sync'] } });
  assert.deepEqual(badge, { outcome: 'success', tab: 'todo', total: todo.total, unreadCount: todo.unreadCount });
  assert.deepEqual(await call('inbox.list', { tab: 'todo', summary: true }), todo);
  assert.equal(todo.total, 2);
  assert.equal(todo.nextCursor, null);
  assert.deepEqual(todo.names, { lark: '飞书', mail: '邮箱' });
  const lark = todo.items.find((card: any) => card.connector === 'lark');
  assert.equal(lark.connectorIcon, 'lark');
  assert.equal(lark.connectorName, '飞书');
  assert.equal(todo.items.find((card: any) => card.connector === 'mail').connectorIcon, null);
  const only: any = await call('inbox.list', { tab: 'todo', connector: ['mail'] });
  assert.deepEqual(only.items.map((card: any) => card.title), ['邮箱来的']);
  assert.equal(only.total, 2, 'the total is the tab\'s, not the filter\'s');

  const full: any = await call('inbox.get', { id: lark.id });
  assert.equal(full.record.text, 'l1 的原文');
  assert.match(full.draft.brief, /l1 的原文/);
  assert.equal(full.draft.sourceRef, 'lark:l1');
  await assert.rejects(call('inbox.list', { tab: 'later' }), { code: 'BAD_REQUEST' });
  await assert.rejects(call('inbox.get', { id: 0 }), { code: 'BAD_REQUEST' });
  assert.equal((await call('inbox.get', { id: 9999 }) as any).outcome, 'needs_clarification');
});

test('a conversation record in full also says its messages one by one (for the phone to set as a talk), and a record that is not a conversation does not', async (t) => {
  const { call, ingest } = world(t);
  // Times without an offset are the machine's own, as the lines of the text are written on it.
  const [talk] = ingest('lark', [
    { id: 'm1', kind: 'message', thread: 'omt_1', title: '同步下 staging', from: '陈明', at: '2026-11-17T19:15:00', text: '这个是 api 加密的参数' },
    { id: 'm2', kind: 'message', thread: 'omt_1', title: '同步下 staging', from: '魏文豪', at: '2026-11-17T19:16:00', text: '你要看配置？\n在 nacos 里' },
    { id: 'm3', kind: 'message', thread: 'omt_1', title: '同步下 staging', from: '陈明', at: '2026-11-18T09:04:00', text: '同步下 staging 吧' },
  ]);
  const [mail] = ingest('mail', [raw('m9')]);
  const full: any = await call('inbox.get', { id: talk.id });
  assert.deepEqual(full.record.messages, [
    { at: '11-17 19:15', from: '陈明', text: '这个是 api 加密的参数' },
    { at: '11-17 19:16', from: '魏文豪', text: '你要看配置？\n在 nacos 里' },
    { at: '11-18 09:04', from: '陈明', text: '同步下 staging 吧' },
  ]);
  assert.equal(full.record.text.split('\n').length, 4, 'the text is still there as it was: an older phone shows it');
  assert.equal('messages' in (await call('inbox.get', { id: mail.id }) as any).record, false);
});

test('inbox unread receipts name the displayed revision; fetching never acknowledges it, and handling clears it', async (t) => {
  const { call, inbox, ingest } = world(t);
  const [record] = ingest('lark', [{
    id: 'm1', kind: 'message', thread: 'read-thread', title: 'First',
    from: 'Alice', at: '2026-11-17T19:15:00', text: 'First message',
  }]);
  const list = async (tab = 'todo') => await call('inbox.list', { tab }) as any;
  const detail = async () => (await call('inbox.get', { id: record.id }) as any).record;
  const first = await detail();
  assert.equal(first.unread, true);
  assert.equal((await list()).unreadCount, 1, 'getting text for an agent or an action does not mark it read');

  ingest('lark', [{
    id: 'm2', kind: 'message', thread: 'read-thread', title: 'Second',
    from: 'Alice', at: '2026-11-17T19:16:00', text: 'Second message',
  }]);
  const newer = await detail();
  assert.ok(newer.revision > first.revision);
  const stale: any = await call('inbox.read', { id: record.id, revision: first.revision });
  assert.equal(stale.record.unread, true, 'an old screen cannot read a message that arrived later');
  assert.equal(stale.unreadCount, 1);

  await call('inbox.mark', { action: 'done', ids: [record.id] });
  assert.equal((await list()).items.length, 0);
  assert.equal((await list('done')).unreadCount, 0, 'a handled message carries no unread state (owner, 2026-11-21)');
  const read: any = await call('inbox.read', { id: record.id, revision: newer.revision });
  assert.equal(read.unreadCount, 0);
  assert.equal(read.record.unread, false);
  assert.equal(read.record.done, true);
  assert.equal(read.outcome, 'no_op', 'handling had already brought the receipt up to date');
  assert.equal((await call('inbox.read', { id: record.id, revision: newer.revision }) as any).outcome, 'no_op');
  await call('inbox.mark', { action: 'restore', ids: [record.id] });
  assert.equal((await list()).items[0].unread, false, 'restoring a handled row does not make its old content unread');
  await assert.rejects(call('inbox.read', { id: record.id, revision: 0 }), { code: 'BAD_REQUEST' });
  assert.equal((await call('inbox.read', { id: record.id, revision: newer.revision + 1 }) as any).code, 'invalid_request');
  await call('inbox.mark', { action: 'delete', ids: [record.id] });
  assert.equal((await call('inbox.read', { id: record.id, revision: newer.revision }) as any).code, 'unknown_record');
  assert.equal(inbox.execute('list').unreadCount, 0);
});

test('a handled message carries no unread state: handling clears it, a later change to its text does not bring it back, an issue made of it is handled too', async (t) => {
  const { call, issues, ingest } = world(t);
  const [marked, linked] = ingest('lark', [raw('h1'), raw('h2')]);
  const count = async (tab: string) => (await call('inbox.list', { tab }) as any).unreadCount;
  const card = async (id: number) => (await call('inbox.get', { id }) as any).record;
  assert.equal(await count('todo'), 2);

  await call('inbox.mark', { action: 'done', ids: [marked.id] });
  assert.equal((await card(marked.id)).unread, false);
  assert.equal(await count('done'), 1, 'the other message is still unread');

  const before = (await card(marked.id)).revision;
  ingest('lark', [{ id: 'h1', update: true, title: '改了标题' }]);
  assert.ok((await card(marked.id)).revision > before, 'its content did change');
  assert.equal((await card(marked.id)).unread, false);
  assert.equal(await count('done'), 1);

  issues.inbox.link(linked.id, { issueId: issues.add({ title: '跟进' }).issue.id, verdict: 'note' });
  assert.equal((await card(linked.id)).unread, false);
  assert.equal(await count('todo'), 0);
});

test('the owner\'s marks work on several records at once, and Restore takes them off', async (t) => {
  const { call, ingest } = world(t);
  const [a, b, c] = ingest('mail', [raw('a'), raw('b'), raw('c')]);
  assert.deepEqual(await call('inbox.mark', { action: 'done', ids: [a.id, b.id] }), { outcome: 'success', changed: 2 });
  assert.deepEqual((await call('inbox.list', { tab: 'todo' }) as any).items.map((card: any) => card.title), ['来信 c']);
  assert.deepEqual((await call('inbox.list', { tab: 'done' }) as any).items.length, 2);
  assert.deepEqual(await call('inbox.mark', { action: 'delete', ids: [c.id] }), { outcome: 'success', changed: 1 });
  assert.equal((await call('inbox.list', { tab: 'todo' }) as any).total, 0);
  assert.deepEqual(await call('inbox.mark', { action: 'restore', ids: [a.id, b.id, c.id] }), { outcome: 'success', changed: 3 });
  assert.equal((await call('inbox.list', { tab: 'todo' }) as any).total, 3);
  await assert.rejects(call('inbox.mark', { action: 'ignore', ids: [a.id] }), { code: 'BAD_REQUEST' }); // there is no ignore any more
  await assert.rejects(call('inbox.list', { tab: 'ignored' }), { code: 'BAD_REQUEST' });
  assert.equal((await call('inbox.mark', { action: 'done', ids: [9999] }) as any).outcome, 'needs_clarification');
  await assert.rejects(call('inbox.mark', { action: 'burn', ids: [1] }), { code: 'BAD_REQUEST' });
  await assert.rejects(call('inbox.mark', { action: 'done', ids: [] }), { code: 'BAD_REQUEST' });
  await assert.rejects(call('inbox.mark', { action: 'done', ids: ['1'] }), { code: 'BAD_REQUEST' });
  await assert.rejects(call('inbox.mark', { action: 'done', ids: Array.from({ length: 201 }, (_, i) => i + 1) }), { code: 'BAD_REQUEST' });
});

test('the phone can ask for more context for a record, and the record says whether it is being completed', async (t) => {
  const { call, ingest } = world(t);
  const [a] = ingest('lark', [raw('a')]);
  assert.deepEqual(await call('inbox.complete', { id: a.id }), { outcome: 'success', started: true });
  const got: any = await call('inbox.get', { id: a.id });
  assert.equal(typeof got.record.completing, 'boolean');
  assert.ok('completeError' in got.record);
  assert.equal(((await call('inbox.complete', { id: 9999 })) as any).outcome, 'needs_clarification');
  await assert.rejects(call('inbox.complete', { id: 'x' }), { code: 'BAD_REQUEST' });
});

test('sharing records to an issue, or to the session of one, says which issue and how many', async (t) => {
  const { issues, call, ingest } = world(t);
  const [a, b] = ingest('lark', [raw('a'), raw('b')]);
  const plain = issues.add({ title: '收票据' }, { actor: 'owner' }).issue;
  const withSession = issues.add({ title: '和 agent', project: { name: 'ai', path: '/p/ai' }, agent: 'claude', session: 'dsh:abc' }, { actor: 'owner' }).issue;
  const shared: any = await call('inbox.share', { ids: [a.id], issue: plain.id });
  assert.deepEqual([shared.outcome, shared.changed, shared.issue.id], ['success', 1, plain.id]);
  assert.equal(issues.get(plain.id).log.filter((entry: any) => entry.kind === 'note').length, 1);
  const toSession: any = await call('inbox.share', { ids: [b.id], issue: withSession.id, to: 'session' });
  assert.deepEqual([toSession.outcome, toSession.changed], ['success', 1]);
  const refused: any = await call('inbox.share', { ids: [b.id], issue: plain.id, to: 'session' });
  assert.equal(refused.outcome, 'needs_clarification');
  assert.equal(refused.code, 'no_session');
  await assert.rejects(call('inbox.share', { ids: [a.id], issue: 'x' }), { code: 'BAD_REQUEST' });
  await assert.rejects(call('inbox.share', { ids: [a.id], issue: plain.id, to: 'elsewhere' }), { code: 'BAD_REQUEST' });
});

test('forwarding with a note is opt-in and sends the note above all records in one message', async (t) => {
  const deliveries: Array<{ issue: number, text: string, sourceRecords: number[] }> = [];
  const { issues, call, ingest } = world(t, { onForward: (issue, text, { sourceRecords }) => {
    deliveries.push({ issue, text, sourceRecords });
    return { outcome: 'success' };
  } });
  const issue = issues.add({ title: '排查', project: { name: 'Dudu', path: '/p/dudu' }, agent: 'claude', session: 'dsh:abc' }).issue;
  const ids = ingest('lark', [raw('a'), raw('b')]).map((record: any) => record.id);
  const context = { client: { capabilities: ['inbox.forward-note'] } };
  const legacy = await call('issue.pick', { withSession: true });
  assert.deepEqual(await call('issue.pick', { withSession: true }, context), { ...legacy, forwardNote: true });
  assert.equal(Object.hasOwn(legacy, 'forwardNote'), false);

  const note = '先确认受影响的版本。\n再检查重连。';
  const selected = { issue: issue.id, ids };
  await assert.rejects(call('inbox.forward', { ...selected, note }), { code: 'UNSUPPORTED' });
  assert.equal((await call('inbox.forward', { ...selected, note: '字'.repeat(20_000) }, context) as any).code, 'invalid_message');
  assert.equal(deliveries.length, 0);
  assert.equal((await call('inbox.forward', { ...selected, note: ` ${note}\n` }, context) as any).changed, 2);
  assert.equal(deliveries.length, 1);
  assert.deepEqual(deliveries[0].sourceRecords, ids);
  assert.equal(deliveries[0].issue, issue.id);

  await call('inbox.share', { ...selected, to: 'session' });
  await call('inbox.forward', { ...selected, note: '  \n' }, context);
  assert.match(deliveries[1].text, /a 的原文[\s\S]+b 的原文/u);
  assert.equal(deliveries[0].text, `${note}\n\n${deliveries[1].text}`);
  assert.equal(deliveries[2].text, deliveries[1].text);
});

test('a plugin whose issues are not open yet, and a request that is not an object, are answered the way the bridge answers', async () => {
  const idle = createNativeBoard({ fail });
  await assert.rejects(idle.dispatch('board.list', {}), { code: 'UPSTREAM_UNAVAILABLE' });
  await assert.rejects(idle.dispatch('board.list', null as any), { code: 'BAD_REQUEST' });
  await assert.rejects(idle.dispatch('board.nope', {}), { code: 'UNSUPPORTED' });
  const bridge = createNativeBridge({ rpc: { async call() { return {}; }, async open() { throw new Error('no streams'); } } as any, board: { issues: () => ({ outcome: 'success', items: [], groups: [], total: 0 }), inbox: () => ({ outcome: 'success', items: [], unreadCount: 0, facets: { connector: [] } }) } });
  const connection = { authenticated: true, deviceId: 'd', closed: false } as any;
  assert.deepEqual(await bridge.dispatch('board.list', { tab: 'active' }, connection), { outcome: 'success', tab: 'active', total: 0, groups: [] });
  assert.deepEqual(await bridge.dispatch('inbox.list', { tab: 'todo' }, connection), { outcome: 'success', tab: 'todo', items: [], nextCursor: null, names: {}, total: 0, unreadCount: 0 });
});
