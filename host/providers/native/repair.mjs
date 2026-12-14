import { randomUUID } from 'node:crypto';
import { buildSessionEvents } from './session-events.mjs';
import { canReadSessionHistory, readSessionHistory, scanSessionHistory } from '../../dsh-session-history.mjs';

const importedTypes = new Set([
  'permission/preset', 'sandbox/mode', 'approval/policy', 'model/selection', 'session/title',
  'session/end-seed', // DSH's adoption boundary contains no new conversation or work.
  'turn/start', 'turn/end', 'step/start', 'step/end', 'system/message', 'user/message', 'assistant/message', 'tool/call', 'tool/result',
]);
const headerEventTypes = new Set(['permission/preset', 'sandbox/mode', 'approval/policy']);

function createImportedFold(route, nativeSessionId) {
  let valid = true;
  let starts = 0;
  let prompts = 0;
  let replies = 0;
  let surface = false;
  let head = false;
  let nativeTurns = false;
  let selection;
  let title;
  const copied = new Map();
  return {
    consume(events) {
      for (const event of events) {
        if (!importedTypes.has(event.type)) { valid = false; return true; }
        if (event.type === 'system/message') {
          const message = event.data.message;
          if (surface || event.surfaceOp !== 'append' || message?.source?.kind !== 'system-prompt' ||
              message.content?.length !== 0) { valid = false; return true; }
          head = true;
        }
        if (event.surfaceOp) surface = true;
        if (event.type === 'turn/start') starts++;
        if (event.type === 'user/message') {
          if (event.surfaceOp !== 'append' || event.data.source?.kind !== 'user') { valid = false; return true; }
          prompts++;
        }
        if (event.type === 'assistant/message') {
          const source = event.data.message?.source;
          if (source?.kind !== 'model' || source.provider !== route ||
              source.replayState?.harness !== route || source.replayState?.nativeSessionId !== nativeSessionId) { valid = false; return true; }
          replies++;
          nativeTurns ||= Boolean(source.replayState.nativeTurnId);
        }
        if (event.type === 'model/selection') selection = event.data;
        if (event.type === 'session/title') title = event.data?.title;
        if (headerEventTypes.has(event.type)) copied.set(event.type, event.data);
      }
      return false;
    },
    finish() {
      const log = valid && prompts > 0 && replies > 0 ? { starts, prompts, head, nativeTurns } : null;
      return { log, selection, title, copied };
    },
  };
}

function importedLog(events, route, nativeSessionId) {
  const fold = createImportedFold(route, nativeSessionId);
  fold.consume(events);
  return fold.finish().log;
}

/** Old importers closed each partial poll as a separate turn. Only a pure imported copy is eligible for rebuilding. */
export function hasImportedContinuations(events, route, nativeSessionId) {
  const log = importedLog(events, route, nativeSessionId);
  return Boolean(log && !log.nativeTurns && log.starts > log.prompts);
}

export function hasMissingImportedHead(events, route, nativeSessionId) {
  const log = importedLog(events, route, nativeSessionId);
  return Boolean(log && !log.head);
}

/**
 * Append-only DSH logs cannot be truncated. Rebuild an idle, import-only copy from completed native turns and retain the old
 * copy in DSH's archive. Real DSH requests, inbox work, unknown events and running sessions are never replaced.
 */
export function createImportRepair({ persistence, controller = () => undefined, query = () => undefined, agents, sessions = () => undefined, workspaces, links, rebind = async () => undefined }) {
  const services = () => ({ controller: controller(), query: query() });
  const liveOf = (id) => sessions()?.get(id);
  const readRepairInfo = async (sessionId, route, nativeSessionId) => {
    const fold = createImportedFold(route, nativeSessionId);
    const scanned = await scanSessionHistory({
      id: sessionId, persistence: persistence(), live: liveOf, direction: 'forward',
      visit: (page) => fold.consume(page),
    });
    if (scanned) return { ...fold.finish(), header: scanned.header, source: scanned.source, revision: scanned.revision, count: scanned.count };
    if (!canReadSessionHistory(services())) return null;
    const original = await readSessionHistory(services(), sessionId);
    if (!original) return null;
    fold.consume(original.events);
    return { ...fold.finish(), header: original.header, source: 'query', count: original.events.length };
  };
  const unchanged = async (sessionId, before) => {
    if (before.source === 'live') {
      const live = liveOf(sessionId);
      return Boolean(live && live.seq === before.count);
    }
    if (before.source === 'prepared') {
      if (liveOf(sessionId)) return false;
      const after = await persistence()?.stat?.(sessionId);
      return Boolean(after && after.revision === before.revision
        && (after.eventCount === undefined || after.eventCount === before.count));
    }
    const current = await readSessionHistory(services(), sessionId);
    return current.events.length === before.count;
  };
  return async ({ sessionId: previousId, history, route }) => {
    const registry = workspaces();
    if (!registry?.archiveSession || !registry?.unarchiveSession || !history.turns.length) return null;
    if ((agents()?.get(previousId)?.status ?? 'idle') !== 'idle') return null;
    const original = await readRepairInfo(previousId, route, history.id);
    if (!original?.log || !((!original.log.nativeTurns && original.log.starts > original.log.prompts) || !original.log.head)) return null;
    const selection = original.selection;
    if (selection?.provider !== route) return null;
    const title = original.title ?? history.title;
    const workspace = await registry.create(history.cwd);
    const sessionId = `session-${randomUUID()}`;
    const { header, events } = buildSessionEvents({
      history: { ...history, turns: history.turns.filter((turn) => turn.complete !== false) },
      route, sessionId, model: selection.model, effort: selection.reasoningEffort, title,
      preset: original.header?.agentPreset,
    });
    for (const event of events.slice(0, 3)) {
      const selected = original.copied.get(event.type);
      if (selected) event.data = { ...selected };
    }
    const handle = await persistence().create(header);
    let archived = false;
    let undo;
    try {
      try { await handle.append(events); await handle.flush(); }
      finally { await handle.close(); }
      await workspace.attachSession(sessionId);
      // Refuse if work began or any event changed while the replacement was being stored.
      if (!(await unchanged(previousId, original)) || (agents()?.get(previousId)?.status ?? 'idle') !== 'idle') {
        await registry.archiveSession(sessionId);
        return null;
      }
      await registry.archiveSession(previousId);
      archived = true;
      undo = await rebind(previousId, sessionId);
      await links.replace({ route, nativeSessionId: history.id, previousId, sessionId });
      return { sessionId, previousId, workspaceId: workspace.id, updated: true, repaired: true, title };
    } catch (error) {
      await undo?.();
      if (archived) await registry.unarchiveSession(previousId);
      await registry.archiveSession(sessionId).catch(() => {});
      throw error;
    }
  };
}
