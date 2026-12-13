import { withAbort } from './providers/async.mjs';

export function canReadSessionHistory({ query, controller } = {}) {
  return typeof query?.observeSession === 'function' || typeof query?.readSession === 'function' || typeof controller?.inspect === 'function';
}

export async function scanSessionHistory({ id, persistence, live, signal, pageSize = 128, direction = 'forward', visit }) {
  signal?.throwIfAborted();
  const session = live?.(id);
  if (session && Number.isSafeInteger(session.seq) && (typeof session.readEvents === 'function' || typeof session.eventAt === 'function')) {
    const count = session.seq;
    const offsets = direction === 'backward'
      ? Array.from({ length: Math.ceil(count / pageSize) }, (_, index) => Math.max(0, count - (index + 1) * pageSize))
      : Array.from({ length: Math.ceil(count / pageSize) }, (_, index) => index * pageSize);
    for (const offset of offsets) {
      signal?.throwIfAborted();
      const end = Math.min(count, offset + pageSize);
      const events = typeof session.readEvents === 'function'
        ? await session.readEvents(offset, end)
        : Array.from({ length: end - offset }, (_, index) => session.eventAt(offset + index));
      if (!Array.isArray(events) || events.length !== end - offset || events.some((event, index) => event?.seq !== offset + index)) {
        throw new Error('The live DSH session changed during a paged read.');
      }
      if (await visit(events, offset)) break;
    }
    return { header: session.header, source: 'live', revision: undefined, count };
  }
  const store = typeof persistence === 'function' ? persistence() : persistence;
  if (typeof store?.stat !== 'function' || (typeof store.openAtRevision !== 'function' && typeof store.open !== 'function')) return undefined;
  const snapshot = await store.stat(id, { signal });
  if (typeof snapshot?.revision !== 'string' || snapshot.eventCount !== undefined
    && (!Number.isSafeInteger(snapshot.eventCount) || snapshot.eventCount < 0)) return undefined;
  const handle = typeof store.openAtRevision === 'function'
    ? await store.openAtRevision(id, 'read', snapshot.revision, { signal })
    : await store.open(id, 'read', { signal });
  if (!handle) return undefined;
  try {
    signal?.throwIfAborted();
    const result = await handle.read(0, snapshot.eventCount ?? Number.MAX_SAFE_INTEGER, { signal });
    const events = result?.events;
    if (!Array.isArray(events) || snapshot.eventCount !== undefined && events.length !== snapshot.eventCount
      || events.some((event, index) => event?.seq !== index)) {
      throw new Error('The DSH session returned an incomplete indexed history.');
    }
    const pageCount = Math.ceil(events.length / pageSize);
    const offsets = direction === 'backward'
      ? Array.from({ length: pageCount }, (_, index) => Math.max(0, events.length - (index + 1) * pageSize))
      : Array.from({ length: pageCount }, (_, index) => index * pageSize);
    for (const offset of offsets) {
      signal?.throwIfAborted();
      if (await visit(events.slice(offset, Math.min(events.length, offset + pageSize)), offset)) break;
    }
    const after = await store.stat(id, { signal });
    if (after?.revision !== snapshot.revision || JSON.stringify(after?.header) !== JSON.stringify(snapshot.header ?? handle.header)) return undefined;
    return { header: handle.header ?? snapshot.header, source: 'prepared', revision: snapshot.revision, count: events.length };
  } finally { await handle.close(); }
}

/** Share DSH's immutable event cut; release the preparation lease even on cancellation or a failed read. */
async function observeHistory(query, sessionId, signal) {
  const pending = Promise.resolve(query.observeSession(sessionId, { projectionMode: 'none', ...(signal ? { signal } : {}) }));
  let taken = false;
  try {
    const observation = await (signal ? withAbort(pending, signal) : pending);
    taken = true;
    try {
      signal?.throwIfAborted();
      const header = observation.header;
      return { session: header, meta: header, header, inheritedEventCount: observation.inheritedEventCount, events: observation.events,
        source: observation.source, revision: observation.revision, cursor: observation.cursor };
    } finally { observation[Symbol.dispose](); }
  } finally {
    // A host can finish after its caller stops waiting. That late lease must not pin the prepared history.
    if (!taken) void pending.then((observation) => { observation[Symbol.dispose](); }, () => {});
  }
}

/** Read-only, live-preferred history. Detached readSession snapshots clone/replay the whole log twice per mirror step. */
export async function readSessionHistory({ query, controller }, sessionId, signal) {
  signal?.throwIfAborted();
  if (typeof query?.observeSession === 'function') return observeHistory(query, sessionId, signal);
  let pending;
  if (typeof query?.readSession === 'function') pending = query.readSession(sessionId);
  else if (typeof controller?.inspect === 'function') pending = controller.inspect(sessionId, signal);
  else throw Object.assign(new Error('UNSUPPORTED'), { code: 'UNSUPPORTED' });
  const result = await (signal ? withAbort(pending, signal) : pending);
  // Older consumers name the same immutable session header meta or header.
  const header = result.header ?? result.meta ?? result.session;
  return { ...result, meta: header, header };
}
