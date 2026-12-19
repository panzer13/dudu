// What changed in a list since a phone last had it, so that the phone is sent those rows and not the whole list again (owner, 2026-12-10: 「为什么有一条消息变化的时候，需要重新拉全部的几百个会话」,
// 「某个会话状态变了，那变了为什么不能推这一行记录呢」). The board is about 82 KB with 114 rows and the sidebar's list about 38 KB with 152, and a change of one row used to send either of them whole.
//
// A list answer already has a version (host/native-answer-version.mjs), made from the whole answer. The history remembers the rows of the last few answers under their versions: a phone that says which
// version it holds (`known`) is told what changed between that and now, as the rows that are new or different, the ids that are gone, and where each changed row goes. A version that is not remembered (too
// old, or from before the plugin started) has no delta, and the phone is sent the whole list as before.
//
import { versionedAnswer } from './native-answer-version.mjs';

// Send an unchanged row too if its order moved independently of its fields.

/** One list as it was: its rows by id, as JSON, and their order. */
export function listSnapshot(rows) {
  const json = new Map();
  const order = [];
  for (const row of rows) {
    if (!(typeof row?.id === 'string' && row.id || Number.isSafeInteger(row?.id)) || json.has(row.id)) return undefined;
    json.set(row.id, JSON.stringify(row));
    order.push(row.id);
  }
  return { json, order };
}

export function listDelta(before, rows, current = listSnapshot(rows)) {
  if (!before || !current) return undefined;
  const upserts = [];
  const stable = before.order.filter((id) => before.json.get(id) === current.json.get(id));
  let nextStable = 0;
  let previous = null;
  for (const row of rows) {
    if (row.id === stable[nextStable]) nextStable++;
    else upserts.push({ after: previous, row });
    previous = row.id;
  }
  const removed = before.order.filter((id) => !current.json.has(id));
  return { upserts, removed, count: rows.length };
}

export function createListHistory({ keep = 16 } = {}) {
  const versions = new Map();

  return {
    /** Remember the rows of an answer under its version. A list with no ids, or the same id twice, is not remembered: it is always sent whole. */
    record(version, rows) {
      const snapshot = listSnapshot(rows);
      versions.delete(version);
      if (!snapshot) return;
      versions.set(version, snapshot);
      while (versions.size > keep) versions.delete(versions.keys().next().value);
    },

    /**
     * What changed between the rows remembered under `known` and `rows` now: `{ upserts: [{ after, row }], removed: [id], count }`, or undefined when there is nothing to compare with.
     * `count` is the number of rows now, for the phone to check that what it holds after applying this is the list.
     */
    since(known, rows) {
      const before = typeof known === 'string' ? versions.get(known) : undefined;
      return before && listDelta(before, rows);
    },
  };
}

export function versionedList(answer, key, known, history) {
  const result = versionedAnswer(answer, known);
  if (!history || !Array.isArray(answer[key])) return result;
  const delta = !result.unchanged && history.since(known, answer[key]);
  history.record(result.version, answer[key]);
  if (!delta) return result;
  const { [key]: _rows, ...metadata } = answer;
  return { ...metadata, delta: { base: known, ...delta }, version: result.version };
}

/**
 * The same walk from the other side, which is what a phone does: the rows it holds, with a delta applied, in the order the list has. Kept here so that a test can say that the delta and its application
 * give back the list (the phone's own code does the same in Swift and Kotlin). Returns undefined when the result is not a list of `count` rows, which is the phone's cue to read the whole list.
 */
export function applyListDelta(rows, { upserts, removed, count }) {
  const gone = new Set(removed);
  const replaced = new Set(upserts.map(({ row }) => row.id));
  const result = rows.filter((row) => !gone.has(row.id) && !replaced.has(row.id));
  for (const { after, row } of upserts) {
    const index = after === null ? 0 : result.findIndex((item) => item.id === after) + 1;
    if (after !== null && index === 0) return undefined;
    result.splice(index, 0, row);
  }
  return result.length === count ? result : undefined;
}
