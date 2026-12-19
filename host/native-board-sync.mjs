import { Buffer } from 'node:buffer';
import { randomUUID } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import { openBoardJournal } from './native-board-journal.mjs';
import { understands } from './native-client.mjs';
import { CONFIG_VERSION } from './native-config.mjs';
import { listDelta, listSnapshot } from './native-list-delta.mjs';
import { nativeLocale } from './native-locale.mjs';
import { CONVERSATION_SYNC } from './native-conversation-sync.mjs';
import { withAbort } from './providers/async.mjs';

export const BOARD_SYNC = 'board.sync';
export const BOARD_MESSAGES = 'board.messages';
export const BOARD_FIELDS = 'board.fields';
export const BOARD_LIST = { tab: 'all', layout: 'chat', filterData: true };
export const isBoardList = (params) => params.tab === BOARD_LIST.tab && params.layout === BOARD_LIST.layout && params.filterData === true;
const MAX_BATCH_BYTES = 32 * 1024;
const MAX_HISTORY_BYTES = 1024 * 1024;
const BOARD_RECHECK_MS = 30_000;
const MAX_MESSAGE_READS = 6;
const MESSAGE_READ_MS = 15_000;
const MESSAGE_RETRY_MS = 2_000;

function changedFields(previous, next) {
  const entries = [];
  for (const key of new Set([...Object.keys(previous), ...Object.keys(next)])) {
    if (isDeepStrictEqual(previous[key], next[key])) continue;
    const value = next[key];
    entries.push([key, key === 'issue' && value && previous.issue ? changedFields(previous.issue, value) : value ?? null]);
  }
  return Object.fromEntries(entries);
}

function boardFields(before, next) {
  const rows = [];
  for (const [id, json] of next.json) {
    const old = before.json.get(id);
    const row = JSON.parse(json);
    delete row.pinned;
    if (old === undefined) { rows.push(row); continue; }
    const previous = JSON.parse(old);
    delete previous.pinned;
    if (isDeepStrictEqual(previous, row)) continue;
    const fields = changedFields(previous, row);
    if (Object.keys(fields).length) rows.push({ id, ...fields });
  }
  return { rows, removed: before.order.filter((id) => !next.json.has(id)), count: next.json.size };
}

// A full snapshot carries each repeated value once. The clients expand it
// before storing their baseline, so field patches use the same names as before.
export function compactBoardRow(row) {
  const { pinned: _pinned, issue, ...fields } = row;
  if (issue) {
    fields.issue = { ...issue };
    if (row.id === `issue:${issue.id}`) delete fields.issue.id;
    for (const name of ['title', 'sessionId']) {
      if (issue[name] === fields[name]) delete fields.issue[name];
      else if (issue[name] === undefined) fields.issue[name] = null;
    }
    if (issue.statusType === issue.status) delete fields.issue.statusType;
    if (issue.priority === 'none') delete fields.issue.priority;
    if (issue.ref === null) delete fields.issue.ref;
  }
  for (const [key, value] of Object.entries({ preview: '', receivedAt: 0, deepSleep: false, unread: false, readSeq: -1, sessionState: 'idle' })) {
    if (fields[key] === value) delete fields[key];
  }
  return fields;
}

/** One current board and an ordered log of changes per presentation, shared by paired connections. */
export function createNativeBoardSync(readBoard, { folder, keep = 256, readMessage, onUpdate, now = Date.now } = {}) {
  const streams = new Map();
  let journal;
  try { journal = openBoardJournal(folder); }
  catch { console.warn('[dudu] Board sync journal unavailable'); }
  const stop = new AbortController();
  let revision = 0;
  const messageRecords = (connection) => Boolean(readMessage && understands(connection.client, BOARD_MESSAGES));
  const streamKey = (connection) => [
    nativeLocale(), understands(connection.client, 'board.latest'), understands(connection.client, CONVERSATION_SYNC),
    messageRecords(connection), understands(connection.client, CONFIG_VERSION),
  ].join(':');

  function withMessages(stream, source) {
    const requested = new Map();
    const conversations = source.map((row) => {
      if (!row.sessionId || !row.messageRead) return row;
      const before = stream.rows?.json.get(row.id);
      const previous = before && JSON.parse(before);
      const sameSession = previous?.sessionId === row.sessionId;
      const kept = sameSession ? previous.messageEntries : undefined;
      const changed = stream.rows && (!sameSession || previous.previewSeq !== row.previewSeq);
      const incoming = row.messageRead.kind === 'message' ? row.readSeq : undefined;
      const positions = [...new Set([row.previewSeq, incoming])].filter((seq) => Number.isSafeInteger(seq) && seq >= 0);
      const messageEntries = [];
      for (const seq of positions) {
        const held = kept?.find((entry) => entry.seq === seq);
        if (held) { messageEntries.push(held); continue; }
        // Old read conversations start with just the list summary. Changes
        // and unread replies carry the same entry the history would render.
        if (!(row.unread && seq === incoming) && !(changed && seq === row.previewSeq)) continue;
        const key = JSON.stringify([row.sessionId, seq]);
        const message = requested.get(key) ?? stream.messages.get(key) ?? stream.reading.get(key)
          ?? { sessionId: row.sessionId, seq };
        requested.set(key, message);
        if (message.entry) messageEntries.push(message.entry);
      }
      const { unread: _unread, preview: summary, receivedAt: at, ...fields } = row;
      let preview = summary;
      let receivedAt = at;
      const pendingPreview = row.previewSeq !== undefined && (changed || row.unread && row.previewSeq === incoming);
      if (pendingPreview && !messageEntries.some((entry) => entry.seq === row.previewSeq)) {
        // A preview for a newly observed position waits for its message.
        fields.previewSeq = sameSession ? previous.previewSeq : undefined;
        fields.previewEntryId = sameSession ? previous.previewEntryId : undefined;
        preview = sameSession ? previous.preview ?? '' : '';
        receivedAt = sameSession ? previous.receivedAt ?? 0 : 0;
        const old = kept?.find((entry) => entry.seq === fields.previewSeq);
        if (old && !messageEntries.some((entry) => entry.id === old.id)) messageEntries.push(old);
      }
      const hasLatest = messageEntries.some((entry) => entry.seq === fields.previewSeq);
      return { ...fields, ...(!hasLatest ? { preview, receivedAt } : {}), messageEntries };
    });
    return { conversations, requested };
  }

  function readMessages(stream) {
    for (const [key, message] of stream.messages) {
      if (stop.signal.aborted || stream.reading.size >= MAX_MESSAGE_READS) return;
      if (message.entry || message.retryAt > now() || stream.reading.has(key)) continue;
      const signal = AbortSignal.any([stop.signal, AbortSignal.timeout(MESSAGE_READ_MS)]);
      stream.reading.set(key, message);
      const reading = Promise.resolve().then(() => readMessage(message.sessionId, message.seq, signal));
      void withAbort(reading, signal).catch(() => undefined).then((entry) => {
        stream.reading.delete(key);
        if (stop.signal.aborted) return;
        if (entry) {
          message.entry = entry;
          if (stream.messages.get(key) === message && !stream.messagesDirty) {
            stream.messagesDirty = true;
            onUpdate?.();
          }
        } else {
          message.retryAt = now() + MESSAGE_RETRY_MS;
        }
        readMessages(stream);
      });
    }
  }

  function publish(stream, answer) {
    const { conversations: source, ...metadata } = answer ?? {};
    if (answer?.outcome !== 'success' || !Array.isArray(source)) {
      throw Object.assign(new Error('Board snapshot unavailable'), { code: 'UPSTREAM_UNAVAILABLE' });
    }
    const { conversations, requested } = stream.messages ? withMessages(stream, source) : { conversations: source };
    if (requested) {
      const time = (row) => row.messageEntries?.find((entry) => entry.seq === row.previewSeq)?.time
        ?? (row.receivedAt || row.issue?.createdAt || 0);
      conversations.sort((a, b) => time(b) - time(a) || a.id.localeCompare(b.id, 'en'));
    }
    const rows = listSnapshot(conversations);
    if (!rows) {
      throw Object.assign(new Error('Board snapshot unavailable'), { code: 'UPSTREAM_UNAVAILABLE' });
    }
    let change;
    if (stream.rows) {
      const delta = listDelta(stream.rows, conversations, rows);
      const fields = boardFields(stream.rows, rows);
      if (delta.upserts.length || fields.rows.length || delta.removed.length || fields.removed.length
        || !isDeepStrictEqual(stream.metadata, metadata)) {
        for (const upsert of delta.upserts) {
          const raw = stream.rows.json.get(upsert.row.id);
          if (!raw || !upsert.row.messageEntries) continue;
          const before = JSON.parse(raw);
          if (before.sessionId === upsert.row.sessionId &&
            JSON.stringify(before.messageEntries) === JSON.stringify(upsert.row.messageEntries)) {
            const { messageEntries: _unchanged, ...row } = upsert.row;
            upsert.row = row;
          }
        }
        const value = { delta, fields, metadata };
        change = { ...structuredClone(value), bytes: Buffer.byteLength(JSON.stringify(value)) };
      }
    }
    if (change || !stream.rows) {
      const history = change ? [...stream.history, change] : stream.history;
      let bytes = stream.bytes + (change?.bytes ?? 0);
      while (history.length > keep || bytes > MAX_HISTORY_BYTES) bytes -= history.shift().bytes;
      const next = { rows, metadata: structuredClone(metadata), sequence: stream.sequence + Number(Boolean(change)), history, bytes };
      if (journal && !stream.memoryOnly) {
        try { journal.save(stream.key, stream, next, change); }
        catch {
          // Other requests must still work if the cache is unwritable. A fresh
          // stream ID prevents a cursor issued in memory from matching disk later.
          console.warn('[dudu] Board sync journal write failed');
          Object.assign(stream, { id: randomUUID(), memoryOnly: true });
          Object.assign(next, { sequence: 0, history: [], bytes: 0 });
        }
      }
      Object.assign(stream, next);
    }
    if (requested) {
      stream.messages = requested;
      stream.source = answer;
      stream.messagesDirty = false;
      readMessages(stream);
    }
    return Boolean(change);
  }

  function refresh(stream, connection) {
    if (!stream.flight) {
      const reading = revision;
      stream.flight = Promise.resolve().then(() => readBoard(connection)).then((answer) => {
        stop.signal.throwIfAborted();
        const updated = publish(stream, stream.messages ? structuredClone(answer) : answer);
        stream.revision = reading;
        if (updated) onUpdate?.();
      }).finally(() => {
        stream.flight = null;
        stream.recheckAt = now() + BOARD_RECHECK_MS;
      });
    }
    return stream.flight;
  }

  function streamFor(connection) {
    const key = streamKey(connection);
    let stream = streams.get(key);
    if (!stream) {
      let previous;
      let memoryOnly = false;
      try { previous = journal?.load(key); }
      catch {
        memoryOnly = true;
        console.warn('[dudu] Board sync journal read failed');
      }
      stream = { id: randomUUID(), sequence: 0, history: [], bytes: 0, ...previous, key, revision: -1, memoryOnly };
      if (messageRecords(connection)) {
        stream.messages = new Map();
        stream.reading = new Map();
      }
      streams.set(key, stream);
    }
    return stream;
  }

  async function current(connection) {
    stop.signal.throwIfAborted();
    const stream = streamFor(connection);
    const wanted = revision;
    while (stream.revision < wanted) await refresh(stream, connection);
    // Cold DSH activity may become available without a live change. Recheck it
    // in the background without holding a response for a current cursor.
    if (now() >= stream.recheckAt) void refresh(stream, connection).catch(() => {});
    if (stream.messagesDirty) publish(stream, stream.source);
    else if (stream.messages?.size) readMessages(stream);
    return stream;
  }

  const cursorAt = (stream, sequence) => `${stream.id}:${sequence}`;
  function replay(stream, cursor, connection) {
    if (typeof cursor !== 'string' || !cursor.startsWith(`${stream.id}:`)) return null;
    const suffix = cursor.slice(stream.id.length + 1);
    const from = Number(suffix);
    const start = stream.sequence - stream.history.length;
    if (String(from) !== suffix || !Number.isSafeInteger(from) || from < start || from > stream.sequence) return null;
    if (from === stream.sequence) return { outcome: 'success', tab: BOARD_LIST.tab, unchanged: true, syncCursor: cursor };

    const patches = [];
    let bytes = 0;
    let metadata;
    for (const change of stream.history.slice(from - start)) {
      if (understands(connection.client, BOARD_FIELDS) && !Object.hasOwn(change, 'fields')) return null;
      const patch = understands(connection.client, BOARD_FIELDS) ? change.fields : change.delta;
      const size = Buffer.byteLength(JSON.stringify(patch));
      if (patches.length && bytes + size > MAX_BATCH_BYTES) break;
      patches.push(patch);
      bytes += size;
      metadata = change.metadata;
    }
    const through = from + patches.length;
    const compact = understands(connection.client, BOARD_FIELDS);
    return { ...metadata, syncBase: cursor, syncCursor: cursorAt(stream, through), [compact ? 'rowPatches' : 'patches']: patches };
  }

  return {
    changed() { revision++; },
    async read(connection, cursor) {
      const stream = await current(connection);
      const update = replay(stream, cursor, connection);
      if (update) return update;
      const rows = stream.rows.order.map((id) => JSON.parse(stream.rows.json.get(id)));
      const snapshot = { ...stream.metadata, syncCursor: cursorAt(stream, stream.sequence) };
      if (understands(connection.client, BOARD_FIELDS)) {
        snapshot.compactRows = rows.map(compactBoardRow).sort((a, b) => a.id < b.id ? -1 : a.id > b.id ? 1 : 0);
      } else {
        snapshot.conversations = rows;
      }
      return snapshot;
    },
    async poll(connection, cursor) {
      stop.signal.throwIfAborted();
      const stream = streamFor(connection);
      if (!cursor.startsWith(`${stream.id}:`)) return { syncBase: cursor, reset: true };
      const reply = replay(await current(connection), cursor, connection);
      return reply ? (reply.unchanged ? null : reply) : { syncBase: cursor, reset: true };
    },
    close() {
      if (stop.signal.aborted) return;
      stop.abort();
      streams.clear();
      journal?.close();
    },
  };
}
