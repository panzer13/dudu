import { mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';

const KEPT = 200;
// A handoff is drawn once it was delivered (`native`: DSH's own loop, which reads the conversation itself), as T3 Code draws it.
const DRAWN = ['injected', 'inline', 'native'];

export const handoffTurnOrdinal = (record) => {
  const match = /^turn-(\d+)$/.exec(record?.delivery?.runId ?? '');
  return match ? Number(match[1]) : 0;
};

/**
 * T3 Code's persisted context handoffs (its `context-handoff.updated` records), for a DSH session: each holds where it went
 * (`delivery`: the target's native session, pending / injected / inline, the item ids it carried) and what the desktop shows
 * above the message that carried it (`rpcIds`, `from`, `to`). The history itself is dropped once delivered. One store per plugin.
 */
export function createContextHandoffStore() {
  let file = null;
  const records = new Map();
  const listeners = new Set();
  let byRequest = null; // request id -> the handoff that message carried (built when asked, dropped on every change)
  const changed = (sessionId) => {
    byRequest = null;
    for (const listener of listeners) { try { listener(sessionId); } catch { /* a listener must not stop a save */ } }
  };
  const save = () => {
    if (!file) return;
    try {
      mkdirSync(dirname(file), { recursive: true, mode: 0o700 });
      const temporary = `${file}.${process.pid}.tmp`;
      writeFileSync(temporary, `${JSON.stringify([...records.values()])}\n`, { mode: 0o600 });
      renameSync(temporary, file);
    } catch { /* a lost record loses the desktop's line and the delivered-item list; the next handoff recomputes from the session */ }
  };
  return {
    open(path) {
      file = path;
      records.clear();
      try {
        const saved = JSON.parse(readFileSync(path, 'utf8'));
        for (const record of Array.isArray(saved) ? saved : []) if (typeof record?.id === 'string' && typeof record.sessionId === 'string') records.set(record.id, record);
      } catch { /* none yet, or one from before the T3 port (no sessionId): dropped */ }
    },
    /** T3's persist(handoff): the record as it is now. A delivered one keeps no history. */
    save(record) {
      const { history, ...rest } = record;
      const kept = ['injected', 'inline'].includes(record.delivery?.status) ? rest : record;
      records.delete(kept.id);
      records.set(kept.id, kept);
      while (records.size > KEPT) records.delete(records.keys().next().value);
      save();
      changed(kept.sessionId);
      return kept;
    },
    /** A phone's conversation draws a handoff above the message that carried it: the record of this request id, or null. */
    requestHandoff(requestId) {
      if (typeof requestId !== 'string') return null;
      if (!byRequest) {
        byRequest = new Map();
        for (const record of records.values()) {
          if (!DRAWN.includes(record.delivery?.status)) continue;
          for (const rpcId of record.rpcIds ?? []) byRequest.set(rpcId, record);
        }
      }
      return byRequest.get(requestId) ?? null;
    },
    /** `listener(sessionId)` after a handoff of that conversation changed. -> the function that stops it. */
    onChange(listener) {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    /** Handoffs of this conversation to this target whose delivery is still pending (T3's uncertain delivery). */
    pendingFor(sessionId, route) {
      return [...records.values()].filter((record) => record.sessionId === sessionId && record.to?.route === route && record.delivery?.status === 'pending' && record.history);
    },
    /** T3's alreadyDeliveredItemIds: what this native session was given before. */
    deliveredItemIds(sessionId, nativeSessionId) {
      const ids = new Set();
      if (!nativeSessionId) return ids;
      for (const record of records.values()) {
        if (record.sessionId === sessionId && record.delivery?.nativeThreadId === nativeSessionId && ['injected', 'inline'].includes(record.delivery.status)) {
          for (const id of record.delivery.itemIds ?? []) ids.add(id);
        }
      }
      return ids;
    },
    /** Rename the placeholder of a native session opened by this very turn to its real id. */
    bindNative(ids, nativeSessionId) {
      for (const id of ids) {
        const record = records.get(id);
        if (record?.delivery) records.set(id, { ...record, delivery: { ...record.delivery, nativeThreadId: nativeSessionId } });
      }
      save();
    },
    /** The latest completed (drawn) handoff for this session, or null. */
    latestFor(sessionId) {
      let found = null;
      for (const record of records.values()) {
        if (record.sessionId !== sessionId || !DRAWN.includes(record.delivery?.status) || !record.rpcIds?.length) continue;
        if (!found || handoffTurnOrdinal(record) >= handoffTurnOrdinal(found)) found = record;
      }
      return found;
    },
    /** What the desktop draws: the delivered handoffs (`native`: DSH's own loop, which reads the conversation itself), newest last. */
    list() {
      return [...records.values()]
        .filter((record) => DRAWN.includes(record.delivery?.status) && record.rpcIds?.length)
        .map(({ id, sessionId, rpcIds, from, to, strategy, coveredRunOrdinals, delivery }) => ({ id, sessionId, rpcIds, from, to, strategy, coveredRunOrdinals, status: delivery.status }));
    },
    get: (id) => records.get(id) ?? null,
  };
}

export const contextHandoffs = createContextHandoffStore();

/** A side of a handoff with the name DSH's model catalog gives its model. */
export function nameOf(catalog, side) {
  if (!side?.provider) return side ?? null;
  const model = catalog?.groups?.find((group) => group.id === side.provider)?.models?.find((item) => item.id === side.model);
  return { ...side, name: model?.name ?? side.model ?? side.provider };
}

/** The route: -> { handoffs: [{ id, sessionId, rpcIds, from, to, ... }] }, the model names read from DSH's catalog. */
export async function handleContextHandoff(store, request, { models } = {}) {
  try {
    const catalog = await Promise.resolve(models?.()).catch(() => null);
    const handoffs = store.list().map((record) => ({ ...record, from: nameOf(catalog, record.from), to: nameOf(catalog, record.to) }));
    return Response.json({ handoffs }, { headers: { 'cache-control': 'no-store' } });
  } catch (error) {
    return Response.json({ error: error instanceof Error ? error.message : String(error) }, { status: 400, headers: { 'cache-control': 'no-store' } });
  }
}
