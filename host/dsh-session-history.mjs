import { Buffer } from 'node:buffer';
import { open as openFile } from 'node:fs/promises';
import { performance } from 'node:perf_hooks';
import { setImmediate as yieldToLoop } from 'node:timers/promises';
import { promisify } from 'node:util';
import * as zlib from 'node:zlib';
import { withAbort } from './providers/async.mjs';

const ZSTD_MAGIC = 0xFD2FB528;
const SCAN_CHUNK = 256 * 1024;
const YIELD_MS = 16;
const SYNC_FRAME_LIMIT = 64 * 1024;
const MAX_SINGLE_FRAME_BYTES = 32 * 1024 * 1024;
const zstdDecompress = typeof zlib.zstdDecompress === 'function' ? promisify(zlib.zstdDecompress) : null;
const zstdDecompressSync = typeof zlib.zstdDecompressSync === 'function' ? zlib.zstdDecompressSync : null;

async function readExact(fh, buffer, offset) {
  let done = 0;
  while (done < buffer.length) {
    const { bytesRead } = await fh.read(buffer, done, buffer.length - done, offset + done);
    if (bytesRead <= 0) return false;
    done += bytesRead;
  }
  return true;
}

async function scanZstdFrameRanges(fh, size, signal) {
  if (size <= 0) return null;
  const windowBuf = Buffer.allocUnsafe(Math.min(SCAN_CHUNK, size));
  let winStart = 0;
  let winLen = 0;
  const ensure = async (fileOffset, needed) => {
    if (fileOffset < winStart || fileOffset + needed > winStart + winLen) {
      const toRead = Math.min(windowBuf.length, size - fileOffset);
      if (toRead < needed) return -1;
      const { bytesRead } = await fh.read(windowBuf, 0, toRead, fileOffset);
      if (bytesRead < needed) return -1;
      winStart = fileOffset;
      winLen = bytesRead;
    }
    return fileOffset - winStart;
  };
  const frames = [];
  let offset = 0;
  let deadline = performance.now() + YIELD_MS;
  while (offset < size) {
    const start = offset;
    if (size - offset < 5) return null;
    const pos = await ensure(offset, 5);
    if (pos < 0 || windowBuf.readUInt32LE(pos) !== ZSTD_MAGIC) return null;
    const desc = windowBuf.readUInt8(pos + 4);
    if ((desc & 24) !== 0) return null;
    const contentSizeFlag = desc >>> 6;
    const singleSegment = (desc & 32) !== 0;
    const checksum = (desc & 4) !== 0;
    const dictFlag = desc & 3;
    const dictBytes = dictFlag === 3 ? 4 : dictFlag;
    const contentSizeBytes = contentSizeFlag === 0 ? (singleSegment ? 1 : 0) : (1 << contentSizeFlag);
    offset += 5 + (singleSegment ? 0 : 1) + dictBytes + contentSizeBytes;
    if (offset > size) return null;
    for (;;) {
      if (size - offset < 3) return null;
      const bpos = await ensure(offset, 3);
      if (bpos < 0) return null;
      const blockHeader = windowBuf.readUIntLE(bpos, 3);
      offset += 3;
      const lastBlock = (blockHeader & 1) !== 0;
      const blockType = (blockHeader >>> 1) & 3;
      const blockSize = blockHeader >>> 3;
      if (blockType === 3) return null;
      offset += blockType === 1 ? 1 : blockSize;
      if (offset > size) return null;
      if (lastBlock) break;
    }
    if (checksum) {
      offset += 4;
      if (offset > size) return null;
    }
    if (offset - start > MAX_SINGLE_FRAME_BYTES) return null;
    frames.push(start, offset);
    if (performance.now() >= deadline) {
      await yieldToLoop();
      signal?.throwIfAborted();
      deadline = performance.now() + YIELD_MS;
    }
  }
  return frames;
}

async function decodeZstdFrame(fh, start, end, signal) {
  signal?.throwIfAborted();
  const raw = Buffer.allocUnsafe(end - start);
  if (!await readExact(fh, raw, start)) return null;
  if (raw.length <= SYNC_FRAME_LIMIT && zstdDecompressSync) return zstdDecompressSync(raw);
  const pending = zstdDecompress(raw);
  return signal ? withAbort(pending, signal) : pending;
}

function parseFrameEvents(buffer) {
  if (!buffer?.length || buffer[buffer.length - 1] !== 10) return null;
  const lines = buffer.toString('utf8', 0, buffer.length - 1).split('\n');
  const events = new Array(lines.length);
  for (let i = 0; i < lines.length; i++) {
    const parsed = JSON.parse(lines[i]);
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)
      || !Number.isSafeInteger(parsed.seq) || typeof parsed.type !== 'string') return null;
    events[i] = parsed;
  }
  return events;
}

/**
 * Stream a DSH v4 multi-frame `.v4.jsonl.zstd` log directly frame-by-frame without going through
 * `persistence.open` (which decompresses, freezes, and pins up to 2 full cold logs in `coldLogMemo`).
 * Returns `undefined` for any unexpected/torn format so the caller falls back cleanly to `persistence.open`.
 */
async function streamV4ZstdSession({ path, expectedId, expectedCount, signal, pageSize, direction, visit }) {
  if (!zstdDecompress && !zstdDecompressSync) return undefined;
  let fh;
  try { fh = await openFile(path, 'r'); } catch { return undefined; }
  try {
    signal?.throwIfAborted();
    const { size } = await fh.stat();
    const frames = await scanZstdFrameRanges(fh, size, signal);
    const frameCount = frames ? frames.length / 2 : 0;
    if (frameCount === 0) return undefined;

    let header;
    try {
      const headerBuf = await decodeZstdFrame(fh, frames[0], frames[1], signal);
      if (!headerBuf?.length || headerBuf[headerBuf.length - 1] !== 10) return undefined;
      const line = headerBuf.toString('utf8', 0, headerBuf.length - 1);
      if (line.includes('\n')) return undefined;
      header = JSON.parse(line);
    } catch (error) {
      if (signal?.aborted) throw error;
      return undefined;
    }
    if (!header || header.type !== 'session' || header.version !== 4 || header.id !== expectedId) return undefined;

    if (frameCount === 1) {
      if (expectedCount !== undefined && expectedCount !== 0) return undefined;
      return { count: 0 };
    }

    let lastEvents;
    try {
      const lastBuf = await decodeZstdFrame(fh, frames[(frameCount - 1) * 2], frames[(frameCount - 1) * 2 + 1], signal);
      lastEvents = parseFrameEvents(lastBuf);
    } catch (error) {
      if (signal?.aborted) throw error;
      return undefined;
    }
    if (!lastEvents?.length) return undefined;
    const totalCount = lastEvents[lastEvents.length - 1].seq + 1;
    if (!Number.isSafeInteger(totalCount) || totalCount <= 0) return undefined;
    if (expectedCount !== undefined && totalCount !== expectedCount) return undefined;

    let deadline = performance.now() + YIELD_MS;
    if (direction === 'backward') {
      let expectedSeq = totalCount - 1;
      let pending = [];
      let stopped = false;
      for (let f = frameCount - 1; f >= 1; f--) {
        const frameEvents = f === frameCount - 1
          ? lastEvents
          : parseFrameEvents(await decodeZstdFrame(fh, frames[f * 2], frames[f * 2 + 1], signal));
        if (!frameEvents?.length) throw new Error('The DSH session returned an incomplete indexed history.');
        for (let i = frameEvents.length - 1; i >= 0; i--) {
          const event = frameEvents[i];
          if (event.seq !== expectedSeq) throw new Error('The DSH session returned an incomplete indexed history.');
          expectedSeq--;
          pending.push(event);
          if (pending.length >= pageSize) {
            const page = pending.reverse();
            pending = [];
            if (await visit(page, page[0].seq)) { stopped = true; break; }
          }
        }
        if (stopped) break;
        if (f > 1 && performance.now() >= deadline) {
          await yieldToLoop();
          signal?.throwIfAborted();
          deadline = performance.now() + YIELD_MS;
        }
      }
      if (!stopped && pending.length > 0) {
        const page = pending.reverse();
        await visit(page, page[0].seq);
      }
      if (!stopped && expectedSeq !== -1) throw new Error('The DSH session returned an incomplete indexed history.');
      return { count: totalCount };
    }

    let expectedSeq = 0;
    let pending = [];
    let stopped = false;
    for (let f = 1; f < frameCount; f++) {
      const frameEvents = f === frameCount - 1
        ? lastEvents
        : parseFrameEvents(await decodeZstdFrame(fh, frames[f * 2], frames[f * 2 + 1], signal));
      if (!frameEvents?.length) throw new Error('The DSH session returned an incomplete indexed history.');
      for (const event of frameEvents) {
        if (event.seq !== expectedSeq) throw new Error('The DSH session returned an incomplete indexed history.');
        expectedSeq++;
        pending.push(event);
        if (pending.length >= pageSize) {
          const page = pending;
          pending = [];
          if (await visit(page, page[0].seq)) { stopped = true; break; }
        }
      }
      if (stopped) break;
      if (f + 1 < frameCount && performance.now() >= deadline) {
        await yieldToLoop();
        signal?.throwIfAborted();
        deadline = performance.now() + YIELD_MS;
      }
    }
    if (!stopped && pending.length > 0) await visit(pending, pending[0].seq);
    if (!stopped && expectedSeq !== totalCount) throw new Error('The DSH session returned an incomplete indexed history.');
    return { count: totalCount };
  } finally {
    await fh.close();
  }
}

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
  if (snapshot.location?.kind === 'jsonl' && typeof snapshot.location.path === 'string'
    && snapshot.location.path.endsWith('.v4.jsonl.zstd')
    && snapshot.header?.version === 4 && snapshot.formatStatus !== 'migration-required') {
    const streamed = await streamV4ZstdSession({
      path: snapshot.location.path,
      expectedId: id,
      expectedCount: snapshot.eventCount,
      signal,
      pageSize,
      direction,
      visit,
    });
    if (streamed) {
      const after = await store.stat(id, { signal });
      if (after?.revision !== snapshot.revision || JSON.stringify(after?.header) !== JSON.stringify(snapshot.header)) return undefined;
      return { header: snapshot.header, source: 'prepared', revision: snapshot.revision, count: streamed.count };
    }
  }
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
