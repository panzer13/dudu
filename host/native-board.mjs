import { Buffer } from 'node:buffer';
import { randomUUID } from 'node:crypto';
import { HARNESS_IDS } from './providers/catalog.mjs';
import { createWithAttachments } from './assistant/issues/create-with-attachments.mjs';
import { validIssueSelection } from './assistant/issues/models.mjs';
import { statusChoices } from './assistant/issues/workflow.mjs';
import { understands } from './native-client.mjs';
import { CONFIG_VERSION } from './native-config.mjs';
import { versionedList, createListHistory } from './native-list-delta.mjs';
import { BOARD_MESSAGES, BOARD_SYNC } from './native-board-sync.mjs';
import { CONVERSATION_SYNC } from './native-conversation-sync.mjs';
import { SEARCH_SCOPES } from './assistant/home/search.mjs';
import { validSearchFilters } from './assistant/home/search-filters.mjs';

/**
 * The capability of a phone whose chat list may show what the owner said last (owner, 2026-11-22: "其他 APP 都会显示我发的消息"): the row's `preview` and `receivedAt` are then those of the newest message of
 * either side, so the row also moves to the top when the owner sends. The shape of the row is the same; a phone that declares nothing (build 143) is answered as it always was.
 */
export const OWN_MESSAGES = 'board.latest';
const SEARCH_FILTERS = 'search.filters';
const FORWARD_NOTE = 'inbox.forward-note';
const INBOX_VERSION = 'inbox.version';
// The board and the Collector for the phone (docs/assistant.md 4.2). The owner is the one asking, here as on the desktop, and the commands are the desktop
// interface's own: `issues/list`, `issues/add`, `inbox/*` (host/assistant/issues/api.mjs, host/assistant/inbox/api.mjs). What changes is the answer: plain,
// small rows (no description, no activity), so that the app draws its lists itself.
//
//   board.list    { tab: 'active' | 'backlog' | 'all', groupKey?, cursor? }   the issues of a tab, grouped by what their agent is doing; with `groupKey` and
//                 `cursor`, the next page of that one group
//                 -> { tab, total, groups: [{ key: 'processing' | 'unread' | 'idle' | 'unassigned', count, nextCursor, items: [row] }] }
//   board.list    { layout: 'chat', tab: 'all', filterData: true } -> the complete chat list, shared pins, and the fields for local filtering
//   issue.get     { id }                                     -> { issue }                          one issue, with its description
//   issue.delete  { id, token? }                             -> { preview, token, issue } or { forgotten, id }; the desktop's preview and deletion
//   issue.update  { id, patch: { status?, priority?, dueAt?, labels?, project? } } -> { issue }
//   issue.assign  { id, agent, project: { name, path }, selection? } -> { issue }; with selection, the model and reasoning level too
//   issue.open    { id }                                     -> { sessionId | null }               the session of the issue, put back in DSH's sidebar if it was folded away
//   issue.pick    { withSession? }                           -> { items: [row] }                   the open issues, the one touched last first (what a record is shared to)
//   issue.options {}                                        -> { statuses, labels, projects, attachments? }   the desktop's creation choices, including its configured default status; `attachments: true`
//                                                                                               when DSH can keep pictures (the app offers them for a new issue only then)
//   issue.parents { q? }                                    -> { items: [row] }                   recent issues or a bounded search, including finished parents
//   issue.project.create { name?, path, createDirectory? }  -> { project }                        the same explicit project creation as on desktop
//   issue.label.create { name, color }                       -> { label }                          one label, using the desktop's palette
//   issue.create  { title, description?, status?, priority?, project?, agent?, labels?, dueAt?, parent?, record?, attachments? }
//                                                           -> { outcome, issue?, attachmentsFailed? }   a new issue; with `record`, made of that collected record and linked to it; `attachments` are
//                                                                                               pictures `[{ name?, mimeType, dataBase64 }]`, kept before the issue is made and shown by its first note
//   inbox.list    { tab: 'todo' | 'done', connector?: [id], cursor? }   -> { items: [card], nextCursor, total, names }
//   inbox.get     { id }                                     -> { record, draft }                  `record.messages` is there when the record is a conversation (one line per message in its text):
//                                                                                               `[{ at: 'MM-DD HH:mm', from, text }]`, for the phone to set as a talk; the text is always there too
//   inbox.mark    { action: 'done' | 'delete' | 'restore', ids }          -> { outcome, changed }
//   inbox.read    { id, revision }                           -> { outcome, record, unreadCount }   only a displayed detail acknowledges its exact content revision
//   inbox.share   { ids, issue, to?: 'issue' | 'session' }           -> { outcome, changed }
//   inbox.forward { ids, issue, note }                              -> { outcome, changed }; an older plugin must reject this request rather than drop the note
//   inbox.complete { id }                                    -> { outcome, started }              more context for one record: its collector's session reads the conversation around it, in the
//                                                                                               background; `inbox.get` then says `completing` and, when it failed, `completeError`
////   search.query  { q, scope?: 'sessions' | 'inbox' | 'tasks', state?: 'todo' | 'done', connector?: [id], filters?, limit? }
//                                                           -> { q, sessions?: { total, items: [entry], indexing?, partial? }, inbox?: { total, items: [card], names: { collectorId: name } }, tasks?: { total, items: [task] } }
//                                                                                               the search page's one request (assistant/home/search.mjs): each place in the rows of its own page, `snippet`
//                                                                                               on an entry or a card whose text matched; with `scope`, `q` may be empty (that place's newest rows)
//
// A row is { id, ref, title, agent, sessionState, deepSleep?, status, statusType, priority, project?, dueAt?, updatedAt, sessionId? }; a card is the inbox's own
// (inbox/api.mjs). An answer that is not a success keeps its `outcome`, `code` and `message`: the app says it failed in its own words.
export const NATIVE_BOARD_METHODS = Object.freeze([
  'board.list', 'board.pin', 'board.read', 'issue.get', 'issue.delete', 'issue.update', 'issue.assign', 'issue.open', 'issue.pick', 'issue.options', 'issue.models', 'issue.parents', 'issue.project.create', 'issue.label.create', 'issue.create',
  'inbox.list', 'inbox.get', 'inbox.read', 'inbox.mark', 'inbox.share', 'inbox.complete', 'inbox.forward',
  'search.query',
]);

const TABS = new Set(['active', 'backlog', 'all']);
const INBOX_TABS = new Set(['todo', 'done']);
const MARKS = new Set(['done', 'delete', 'restore']);
const GROUPS = new Set(['processing', 'unread', 'idle', 'unassigned']);
const PAGE = 50;
const MAX_IDS = 200;
const MAX_TITLE = 300;
const MAX_DESCRIPTION = 20_000;
// The pictures of a new issue: as many as the desktop's dialog (and `issues/message`) take, and only the kinds DSH shows.
const MAX_PICTURES = 100;
const PICTURE_TYPES = new Set(['image/png', 'image/jpeg', 'image/webp', 'image/gif']);

const isRecord = (value) => Boolean(value) && typeof value === 'object' && !Array.isArray(value);
const text = (value, max) => (typeof value === 'string' ? value.slice(0, max) : '');
const positive = (value) => Number.isSafeInteger(value) && value > 0;
/** The DSH session behind an issue's key (`dsh:<id>`); an issue held by a harness alone has none the phone can open. */
const sessionIdOf = (key) => (typeof key === 'string' && key.startsWith('dsh:') && key.length > 4 ? key.slice(4) : null);

function detail(issue) {
  return {
    ...filterRow(issue), description: text(issue.brief, MAX_DESCRIPTION), hasSession: Boolean(issue.session),
    projectInfo: issue.project ? { name: text(issue.project.name, 200), path: issue.project.path ?? null } : null,
    labels: (issue.labels ?? []).map(({ id, name, color }) => ({ id, name, color })),
  };
}

function filterRow(issue) {
  return {
    ...row(issue),
    ...(issue.project?.name ? { project: issue.project.name } : {}),
    createdAt: issue.createdAt,
    source: issue.source,
    ...(issue.labels?.length ? { labels: issue.labels.map(({ id, name, color }) => ({ id, name, color })) } : {}),
  };
}

/** An issue as the app's rows have it. The cards of 嘟嘟's chat (assistant/home/cards.mjs) list issues in this very shape. */
export function boardRow(issue) {
  const sessionId = sessionIdOf(issue.session);
  return {
    id: issue.id, ref: issue.ref ?? null, title: text(issue.title, MAX_TITLE),
    ...(issue.parent ? { parent: {
      id: issue.parent.id, ref: issue.parent.ref ?? null, title: text(issue.parent.title, MAX_TITLE),
      status: issue.parent.status, statusType: issue.parent.statusType,
    } } : {}),
    ...(issue.subIssues ? { subIssues: { total: issue.subIssues.total, done: issue.subIssues.done } } : {}),
    agent: issue.agent ?? null, sessionState: issue.sessionState ?? 'unassigned',
    ...(issue.deepSleep ? { deepSleep: true } : {}),
    status: issue.status, statusType: issue.statusType ?? issue.status, priority: issue.priority ?? 'none',
    ...(issue.project?.name ? { project: text(issue.project.name, 100) } : {}),
    ...(Number.isFinite(issue.dueAt) ? { dueAt: issue.dueAt } : {}),
    updatedAt: issue.updatedAt,
    ...(sessionId ? { sessionId } : {}),
  };
}
const row = boardRow;

const problem = (result) => ({
  outcome: typeof result?.outcome === 'string' ? result.outcome : 'error',
  ...(typeof result?.code === 'string' ? { code: result.code } : {}),
  ...(typeof result?.message === 'string' ? { message: text(result.message, 300) } : {}),
});
const succeeded = (result) => result?.outcome === 'success';

/**
 * `issues(action, body)` and `inbox(action, body)` run the desktop interface's commands (the owner's: every change is written as the owner); each may answer at once or
 * later. `fail(code)` throws the bridge's own error for a request that is not well formed.
 */
export function createNativeBoard({ issues, inbox, projects, getNeedsYouColor, home, search, pictures, fail }) {
  const unavailable = () => fail('UPSTREAM_UNAVAILABLE');
  const askIssues = async (action, body) => (issues ? issues(action, body) : unavailable());
  const askInbox = async (action, body) => (inbox ? inbox(action, body) : unavailable());
  const shortText = (value, max) => typeof value === 'string' && value.trim().length > 0 && value.length <= max;
  const inboxHistories = { todo: createListHistory(), done: createListHistory() };

  async function statusConfig() {
    const result = await askIssues('statuses', {});
    if (!succeeded(result) || !Array.isArray(result.statuses)) return unavailable();
    return statusChoices(result.statuses);
  }

  async function options(_params, context) {
    const [statuses, labels, folders] = await Promise.all([
      askIssues('statuses', {}), askIssues('labels', {}), projects ? projects.list() : unavailable(),
    ]);
    const bad = [statuses, labels, folders].find((result) => !succeeded(result));
    if (bad) return problem(bad);
    return {
      outcome: 'success',
      statuses: statusChoices(statuses.statuses ?? []),
      labels: (labels.labels ?? []).map(({ id, name, color }) => ({ id, name, color })),
      projects: (folders.projects ?? []).map(({ name, path }) => ({ name, path })),
      ...(pictures?.available() ? { attachments: true } : {}),
      ...(understands(context?.client, 'issues.models') ? { modelSelection: true } : {}),
    };
  }

  /** The pictures of a new issue as the app sends them, read strictly: a kind DSH shows, and base64 that is exactly its bytes. Nothing here limits their size. */
  function pictureList(value) {
    if (value === undefined) return [];
    if (!Array.isArray(value) || value.length > MAX_PICTURES || !value.every(isRecord)) fail('INVALID_ATTACHMENT');
    return value.map((item) => {
      const encoded = item.dataBase64;
      if (typeof encoded !== 'string' || !encoded || encoded.length % 4 !== 0 || !/^[A-Za-z0-9+/]*={0,2}$/.test(encoded) || !PICTURE_TYPES.has(item.mimeType)) fail('INVALID_ATTACHMENT');
      const data = Buffer.from(encoded, 'base64');
      if (data.toString('base64') !== encoded) fail('INVALID_ATTACHMENT');
      return { name: text(item.name, 160).replace(/[\\/\u0000-\u001f\u007f]/g, '_').trim() || 'photo', mediaType: item.mimeType, data };
    });
  }

  async function parents(params) {
    if (params.q !== undefined && (typeof params.q !== 'string' || params.q.length > MAX_TITLE)) fail('BAD_REQUEST');
    const q = params.q?.trim() ?? '';
    const words = /[\p{L}\p{N}]/u.test(q);
    // Sub-issues do not nest, so only issues that are not sub-issues themselves can be a parent; ask for more than 20 so the filter leaves enough.
    const result = await askIssues(words ? 'search' : 'list', words ? { q, tab: 'all', limit: 100 } : { tab: 'all', order: 'updated', limit: 100 });
    return succeeded(result) ? { outcome: 'success', items: (result.items ?? []).filter((issue) => !issue.parent).slice(0, 20).map(row) } : problem(result);
  }

  async function createProject(params) {
    if (!shortText(params.path, 1000) || params.name !== undefined && !shortText(params.name, 200)
      || params.createDirectory !== undefined && typeof params.createDirectory !== 'boolean') fail('BAD_REQUEST');
    if (!projects) unavailable();
    const result = await projects.create({
      path: params.path.trim(), ...(params.name === undefined ? {} : { name: params.name.trim() }), createDirectory: params.createDirectory === true,
    });
    return succeeded(result) ? { outcome: 'success', project: { name: result.project.name, path: result.project.path } } : problem(result);
  }

  async function createLabel(params) {
    if (!shortText(params.name, 50) || typeof params.color !== 'string') fail('BAD_REQUEST');
    const result = await askIssues('label-add', { fields: { name: params.name.trim(), color: params.color } });
    return succeeded(result) ? { outcome: 'success', label: result.label } : problem(result);
  }

  async function list(params, context) {
    const tab = params.tab ?? 'active';
    if (!TABS.has(tab)) fail('BAD_REQUEST');
    if (params.layout === 'chat') {
      if (!home) return unavailable();
      const ownMessages = understands(context?.client, OWN_MESSAGES);
      const messagePositions = understands(context?.client, CONVERSATION_SYNC);
      if (params.filterData === true) return home.list(tab, filterRow, undefined, {
        includeStatuses: !issues || !understands(context?.client, CONFIG_VERSION), ownMessages, messagePositions, messageRecords: context?.boardSync === true
          && understands(context.client, BOARD_MESSAGES),
      });
      return home.list(tab, row, undefined, { ownMessages, messagePositions });
    }
    const request = { tab, group: 'sessionState', limit: PAGE };
    if (params.groupKey !== undefined || params.cursor !== undefined) {
      if (!GROUPS.has(params.groupKey) || typeof params.cursor !== 'string' || !params.cursor || params.cursor.length > 200) fail('BAD_REQUEST');
      request.groupFilter = { key: params.groupKey };
      request.cursor = params.cursor;
    }
    const result = await askIssues('list', request);
    if (!succeeded(result)) return { tab, ...problem(result) };
    const appearance = getNeedsYouColor ? { needsYouColor: getNeedsYouColor() } : {};
    const groups = (result.groups ?? []).filter((group) => GROUPS.has(group.key)).map((group) => ({
      key: group.key, count: Number.isSafeInteger(group.count) ? group.count : (group.items ?? []).length,
      nextCursor: typeof group.nextCursor === 'string' ? group.nextCursor : null, items: (group.items ?? []).map(row),
    }));
    // A page of one group comes back flat: the rows of that group, and the cursor of its next page.
    if (request.groupFilter && !result.groups?.length) {
      return { outcome: 'success', tab, ...appearance, total: result.total ?? 0, groups: [{ key: params.groupKey, count: result.total ?? 0, nextCursor: result.nextCursor ?? null, items: (result.items ?? []).map(row) }] };
    }
    return { outcome: 'success', tab, ...appearance, total: Number.isSafeInteger(result.total) ? result.total : 0, groups };
  }

  async function get(params) {
    if (!positive(params.id)) fail('BAD_REQUEST');
    const result = await askIssues('get', { id: params.id, logLimit: 1 });
    if (!succeeded(result) || !result.issue) return problem(result);
    const { issue } = result;
    return {
      outcome: 'success',
      issue: { ...detail(issue), children: issue.children.map(row) },
    };
  }

  async function update(params) {
    const { patch } = params;
    const allowed = new Set(['title', 'status', 'priority', 'dueAt', 'labels', 'project']);
    if (!positive(params.id) || !isRecord(patch) || !Object.keys(patch).length
      || !Object.keys(patch).every((key) => allowed.has(key))) fail('BAD_REQUEST');
    const fields = {};
    if (Object.hasOwn(patch, 'title')) {
      if (!shortText(patch.title, MAX_TITLE)) fail('BAD_REQUEST');
      fields.title = patch.title.trim();
    }
    if (Object.hasOwn(patch, 'status')) {
      if (!shortText(patch.status, 100)) fail('BAD_REQUEST');
      fields.status = patch.status;
    }
    if (Object.hasOwn(patch, 'priority')) {
      if (!['none', 'urgent', 'high', 'medium', 'low'].includes(patch.priority)) fail('BAD_REQUEST');
      fields.priority = patch.priority;
    }
    if (Object.hasOwn(patch, 'dueAt')) {
      if (patch.dueAt !== null && (!Number.isSafeInteger(patch.dueAt) || patch.dueAt < 0)) fail('BAD_REQUEST');
      fields.dueAt = patch.dueAt;
    }
    if (Object.hasOwn(patch, 'labels')) {
      if (!Array.isArray(patch.labels) || patch.labels.length > 50 || !patch.labels.every(positive)) fail('BAD_REQUEST');
      fields.labels = [...new Set(patch.labels)];
    }
    if (Object.hasOwn(patch, 'project')) {
      if (patch.project !== null && (!isRecord(patch.project) || !shortText(patch.project.name, 200)
        || patch.project.path != null && !shortText(patch.project.path, 1000))) fail('BAD_REQUEST');
      fields.project = patch.project === null ? null : { name: patch.project.name.trim(), path: patch.project.path?.trim() ?? null };
    }
    const result = await askIssues('update', { id: params.id, patch: fields });
    return ['success', 'no_op'].includes(result?.outcome) && result.issue
      ? { outcome: 'success', issue: detail(result.issue) } : problem(result);
  }

  async function assign(params) {
    if (!positive(params.id) || ![...HARNESS_IDS, 'deepseek'].includes(params.agent)
      || !isRecord(params.project) || !shortText(params.project.name, 200) || !shortText(params.project.path, 1000)
      || params.selection !== undefined && !validIssueSelection(params.selection, params.agent)) fail('BAD_REQUEST');
    // A selection (newer apps) picks the model and reasoning level too: another agent hands the running session over, the same agent
    // changes the model of its session.
    const result = await askIssues('assign', {
      id: params.id, agent: params.agent, project: { name: params.project.name.trim(), path: params.project.path.trim() },
      ...(params.selection ? { selection: params.selection } : {}),
    });
    return ['success', 'no_op'].includes(result?.outcome) && result.issue
      ? { outcome: 'success', issue: detail(result.issue) } : problem(result);
  }

  async function remove(params) {
    if (!positive(params.id) || params.token !== undefined && !shortText(params.token, 200)) fail('BAD_REQUEST');
    const result = await askIssues('delete', { id: params.id, ...(params.token === undefined ? {} : { token: params.token }) });
    if (!succeeded(result)) return problem(result);
    if (result.preview === true && result.issue && typeof result.token === 'string') {
      return { outcome: 'success', preview: true, token: result.token, issue: row(result.issue) };
    }
    if (result.forgotten === true) return { outcome: 'success', forgotten: true, id: params.id };
    return { outcome: 'error' };
  }

  /** The session of an issue, brought back to DSH's sidebar when it was folded away (as the desktop does when the owner opens it). */
  async function open(params) {
    if (!positive(params.id)) fail('BAD_REQUEST');
    const result = await askIssues('get', { id: params.id, logLimit: 1 });
    if (!succeeded(result) || !result.issue) return problem(result);
    const sessionId = sessionIdOf(result.issue.session);
    if (!sessionId) return { outcome: 'success', sessionId: null };
    const resumed = await askIssues('resume', { id: params.id });
    return ['success', 'no_op'].includes(resumed?.outcome) ? { outcome: 'success', sessionId } : { ...problem(resumed), sessionId: null };
  }

  /** The open issues (Active and Backlog), the one touched last first; the phone searches them itself. */
  async function pick(params, context) {
    const results = await Promise.all(['active', 'backlog'].map((tab) => askIssues('list', { tab, order: 'updated', limit: PAGE })));
    const bad = results.find((result) => !succeeded(result));
    if (bad) return problem(bad);
    const items = results.flatMap((result) => result.items ?? []).sort((a, b) => b.updatedAt - a.updatedAt);
    // Sharing to a session needs an issue that has an agent and a session.
    const chosen = params.withSession === true ? items.filter((issue) => issue.agent && issue.session) : items;
    return {
      outcome: 'success', items: chosen.map(row),
      ...(params.withSession === true && understands(context?.client, FORWARD_NOTE) ? { forwardNote: true } : {}),
    };
  }

  async function create(params) {
    const title = text(params.title, MAX_TITLE).trim();
    if (!title) fail('BAD_REQUEST');
    if (params.description !== undefined && typeof params.description !== 'string') fail('BAD_REQUEST');
    if (params.record !== undefined && !positive(params.record)) fail('BAD_REQUEST');
    if (!validIssueSelection(params.selection, params.agent)) fail('BAD_REQUEST');
    const attached = pictureList(params.attachments);
    const fields = { title, ...(params.description?.trim() ? { brief: text(params.description, MAX_DESCRIPTION).trim() } : {}) };
    if (params.status !== undefined) {
      if (!shortText(params.status, 100)) fail('BAD_REQUEST');
      fields.status = params.status;
    }
    if (params.priority !== undefined) {
      if (!['none', 'urgent', 'high', 'medium', 'low'].includes(params.priority)) fail('BAD_REQUEST');
      fields.priority = params.priority;
    }
    if (params.project !== undefined) {
      if (params.project !== null && (!isRecord(params.project) || !shortText(params.project.name, 200)
        || params.project.path != null && !shortText(params.project.path, 1000))) fail('BAD_REQUEST');
      fields.project = params.project === null ? null : { name: params.project.name.trim(), path: params.project.path?.trim() ?? null };
    }
    if (params.agent !== undefined) {
      if (params.agent !== null && ![...HARNESS_IDS, 'deepseek'].includes(params.agent)) fail('BAD_REQUEST');
      fields.agent = params.agent;
    }
    if (params.labels !== undefined) {
      if (!Array.isArray(params.labels) || params.labels.length > 50 || !params.labels.every(positive)) fail('BAD_REQUEST');
      fields.labels = [...new Set(params.labels)];
    }
    if (params.dueAt !== undefined) {
      if (params.dueAt !== null && (!Number.isSafeInteger(params.dueAt) || params.dueAt < 0)) fail('BAD_REQUEST');
      fields.dueAt = params.dueAt;
    }
    if (params.parent !== undefined) {
      if (params.parent !== null && !positive(params.parent)) fail('BAD_REQUEST');
      fields.parent = params.parent;
    }
    // Made of a collected record: it is marked with its source, and the record is linked to the issue it became.
    if (params.record !== undefined) {
      const got = await askInbox('get', { id: params.record });
      if (!succeeded(got)) return problem(got);
      Object.assign(fields, { source: 'connector', sourceRef: got.draft.sourceRef });
    }
    // The pictures are kept first: one that cannot be kept leaves no issue behind, and the app still has its draft.
    let kept = [];
    if (attached.length) {
      if (!pictures?.available()) unavailable();
      try { kept = await pictures.save(attached); } catch { fail('INVALID_ATTACHMENT'); }
    }
    const made = await createWithAttachments({
      fields, selection: params.selection,
      add: (fields, selection) => askIssues('add', { fields, ...(selection ? { selection } : {}) }),
      prepare: kept.length ? (issue) => askIssues('message', {
        id: issue.id, text: '', attachmentIds: pictures.stage(issue.id, kept), initial: true, requestId: randomUUID(),
      }) : undefined,
      assign: (id, agent, selection) => askIssues('assign', { id, agent, ...(selection ? { selection } : {}) }),
    });
    if (!succeeded(made) || !made.issue) return problem(made);
    if (params.record !== undefined) await askInbox('link', { id: params.record, issue: made.issue.id });
    return { outcome: 'success', issue: row(made.issue), ...(made.attachmentsFailed ? { attachmentsFailed: true } : {}) };
  }

  async function inboxList(params, context) {
    const tab = params.tab ?? 'todo';
    if (!INBOX_TABS.has(tab)) fail('BAD_REQUEST');
    if (params.summary === true && understands(context?.client, BOARD_SYNC)) {
      const result = await askInbox('list', { tab, summary: true });
      return succeeded(result) ? { outcome: 'success', tab, total: result.total, unreadCount: result.unreadCount } : problem(result);
    }
    if (params.cursor !== undefined && (typeof params.cursor !== 'string' || params.cursor.length > 100)) fail('BAD_REQUEST');
    const connector = Array.isArray(params.connector) ? params.connector.filter((id) => typeof id === 'string' && id.length <= 80).slice(0, 20) : undefined;
    const result = await askInbox('list', { tab, limit: PAGE, ...(params.cursor ? { cursor: params.cursor } : {}), ...(connector?.length ? { filter: { connector } } : {}) });
    if (!succeeded(result)) return { tab, ...problem(result) };
    const answer = {
      outcome: 'success', tab, items: result.items, nextCursor: result.nextCursor ?? null, names: result.names ?? {},
      unreadCount: result.unreadCount,
      // What the tab holds in all, whatever is on this page: the sum of its collectors' counts.
      total: (result.facets?.connector ?? []).reduce((sum, facet) => sum + facet.count, 0),
    };
    // The phone reads the first page of a tab about every 5 seconds for the count on the sidebar. A phone that declared `inbox.version` sends back the version of the page it holds (`known`) and, when
    // nothing changed, is answered `{ unchanged: true, version }` instead of the page; any other phone gets the page as always (2026-12-10).
    if (!understands(context?.client, INBOX_VERSION)) return answer;
    const history = understands(context.client, 'lists.push') && !params.cursor && !connector?.length ? inboxHistories[tab] : undefined;
    return versionedList(answer, 'items', params.known, history);
  }

  async function inboxGet(params) {
    if (!positive(params.id)) fail('BAD_REQUEST');
    const result = await askInbox('get', { id: params.id });
    if (!succeeded(result)) return problem(result);
    // A conversation's record carries its `messages` when every line of its text is one (the plugin's `get`): the phone sets it as a talk, and shows the text as it is when not.
    return { outcome: 'success', record: result.record, draft: result.draft };
  }

  async function inboxRead(params) {
    if (!positive(params.id) || !positive(params.revision)) fail('BAD_REQUEST');
    const result = await askInbox('read', { id: params.id, revision: params.revision });
    return ['success', 'no_op'].includes(result?.outcome)
      ? { outcome: result.outcome, unreadCount: result.unreadCount, record: result.record } : problem(result);
  }

  function ids(params) {
    if (!Array.isArray(params.ids) || params.ids.length === 0 || params.ids.length > MAX_IDS || !params.ids.every(positive)) fail('BAD_REQUEST');
    return [...new Set(params.ids)];
  }

  async function inboxMark(params) {
    if (!MARKS.has(params.action)) fail('BAD_REQUEST');
    const result = await askInbox(params.action, { ids: ids(params) });
    return ['success', 'no_op'].includes(result?.outcome) ? { outcome: result.outcome, changed: result.changed ?? 0 } : problem(result);
  }

  async function inboxComplete(params) {
    if (!positive(params.id)) fail('BAD_REQUEST');
    const result = await askInbox('complete', { id: params.id });
    return succeeded(result) ? { outcome: 'success', started: result.started === true } : problem(result);
  }

  async function inboxShare(params, note) {
    if (!positive(params.issue)) fail('BAD_REQUEST');
    if (params.to !== undefined && !['issue', 'session'].includes(params.to)) fail('BAD_REQUEST');
    const result = await askInbox('share', {
      ids: ids(params), issue: params.issue, ...(params.to ? { to: params.to } : {}),
      ...(note === undefined ? {} : { note }),
    });
    return ['success', 'no_op'].includes(result?.outcome)
      ? { outcome: result.outcome, changed: result.changed ?? 0, ...(result.issue ? { issue: { id: result.issue.id, ref: result.issue.ref ?? null } } : {}) }
      : problem(result);
  }

  function inboxForward(params, context) {
    if (!understands(context?.client, FORWARD_NOTE)) fail('UNSUPPORTED');
    if (typeof params.note !== 'string') fail('BAD_REQUEST');
    return inboxShare({ ...params, to: 'session' }, params.note);
  }

  async function searchQuery(params, context) {
    if (!search) return unavailable();
    const filters = understands(context?.client, SEARCH_FILTERS) ? params.filters : undefined;
    if (typeof params.q !== 'string' || params.q.length > 200
      || params.scope !== undefined && !SEARCH_SCOPES.includes(params.scope)
      || params.state !== undefined && !INBOX_TABS.has(params.state)
      || params.connector !== undefined && (!Array.isArray(params.connector) || !params.connector.every((id) => typeof id === 'string' && id.length <= 80))
      || params.limit !== undefined && !(Number.isSafeInteger(params.limit) && params.limit >= 1 && params.limit <= 100)
      || !validSearchFilters(params.scope, filters)
      || !params.q.trim() && params.scope === undefined) fail('BAD_REQUEST');
    const result = await search.query({
      q: params.q, ...(params.scope ? { scope: params.scope } : {}), ...(params.state ? { state: params.state } : {}),
      ...(params.connector?.length ? { connector: params.connector.slice(0, 20) } : {}), ...(params.limit ? { limit: params.limit } : {}),
      ...(filters === undefined ? {} : { filters }),
    }, {
      row, ownMessages: understands(context?.client, OWN_MESSAGES), includeAssistant: false,
      messagePositions: understands(context?.client, CONVERSATION_SYNC),
    });
    return succeeded(result) ? result : problem(result);
  }

  const METHODS = {
    'board.pin': (params) => home ? home.pin(params, fail) : unavailable(),
    'board.read': (params, context) => home ? home.read(params, fail, context?.source) : unavailable(),
    'board.list': list, 'issue.get': get, 'issue.delete': remove, 'issue.update': update, 'issue.assign': assign, 'issue.open': open, 'issue.pick': pick,
    'issue.options': options, 'issue.parents': parents, 'issue.project.create': createProject, 'issue.label.create': createLabel, 'issue.create': create,
    'issue.models': (params) => askIssues('models', { agent: params.agent, project: params.project }),
    'inbox.list': inboxList, 'inbox.get': inboxGet, 'inbox.read': inboxRead, 'inbox.mark': inboxMark,
    'inbox.share': (params) => inboxShare(params), 'inbox.complete': inboxComplete, 'inbox.forward': inboxForward,
    'search.query': searchQuery,
  };
  return {
    statusConfig,
    async dispatch(method, params, context) {
      if (!Object.hasOwn(METHODS, method)) fail('UNSUPPORTED');
      if (!isRecord(params)) fail('BAD_REQUEST');
      return METHODS[method](params, context);
    },
  };
}
