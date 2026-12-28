// The records a collection brought back, kept in issues.db next to the issues they became (docs/assistant.md 3.1, "存" and "读").
//
//   migrateInbox(db)                       the tables; run by the issues schema's migrations, safe to run twice
//   const inbox = createInbox(db, { now })
//
//   ingest(connector, records, { runId })  records from normalizeRecords. One row per (connector, source id, version); a row that is there
//                                          already is only counted. A conversation (`record.conversation`) whose row is still waiting (not handled,
//                                          not shared) takes the messages it did not have, instead of a second row. A record that says `update` is an item given again to
//                                          change what the inbox kept of it: the fields it gives replace the row's (the newest row of that item's id that is not deleted, else the
//                                          newest of the conversation it is in, `thread:<thread>`), whatever its state; the owner's marks, its issue and its number stay, no row
//                                          is made, and one that would change nothing is only counted. -> { added: [row], updated: [row], seen, missed } (`missed`: updates for an
//                                          item the inbox does not have)
//   pending(connector, limit)              the rows not yet judged, oldest first, each with `known` (what is already known of its source id
//                                          and its thread: { issueId, verdict } | null)
//   judge(id, { verdict: 'issue' | 'note' | 'ignore', issueId, reason })   the one judgement a row gets
//   fail(id)                               the model could not judge it; after 3 tries it is let go -> true when it was let go
//   issueFor(connector, sourceId)          the issue this source id became, or null
//   list({ connector, state, thread, issue, since, limit, cursor })   -> { items (no text), nextCursor }
//   search(q, { connector, tab, limit, text })   full text, Chinese included; `connector` an id or a list, `tab` todo | done -> [row without text, or with it when `text`]
//   countMatches(q, { connector, tab })    how many rows that search finds in all
//   get(id, { around, summary })           -> { record, thread: [rows of the same thread, without text] } | null; summary skips body and thread
//   forIssue(issueId)                      the rows that became or fed this issue
//   dropUntouched(connector)               the rows of a collector that was removed which the owner never dealt with (the widget's "待处理": no issue, not
//                                          handled, not deleted) are deleted for good; what the owner marked or made an issue of stays -> the number deleted
//   prune()                                30 days after judgement the text of a row that has no issue is cleared; a year after, the row goes
//   browse({ tab, connector, since, limit, cursor })   the collector widget's list: tab todo | done, newest first -> { items, nextCursor, facets }
//   done(id) / remove(id)                  the owner's own marks, for a row that has no issue: dealt with by themselves (listed under "done"), or wrong
//                                          (gone from every list; the row stays, so that the same message is not collected again). restore(id) takes any
//                                          mark off: a deleted row is back where it was, a handled one is waiting again, and a row shared or made into
//                                          an issue by mistake is unlinked and waiting again too (the issue's own note of it is untouched)
//   link(id, { issueId, verdict })         the owner made an issue of the row (verdict 'issue') or shared it to one (verdict 'note')
//   probeState(connector, command) / keepProbe(connector, command, { hash, output }) / dropProbe(connector)   what a collector's pre-check command said at its last collection (collectors/probe.mjs)
//   lastMe(connector)                      who the owner is on that source, as the latest collection that said so named them: { name, id } | null
//   startRun / finishRun / lastRun / lastFinished / lastGood / lastStarted   collect_runs: one row per collection of a connector
//
// A row is 'new' until judged, then 'done' (verdict, issue, reason), or 'let_go' (the model could not judge it three times) or 'dropped'
// (more than 1,000 waited for one connector: the oldest are given up). Text is not taken as an instruction anywhere in here.
// The owner's marks sit beside that and change none of it: `done_at` (they dealt with it themselves, no issue made),
// `deleted_at` (it was wrong) and `by_owner` (the owner, not 嘟嘟, decided the issue).
import { createHash } from 'node:crypto';
import { matchQuery, segment } from '../segment.mjs';
import { addMessages, mergeMessages, newestSaid, titleFromText } from './records.mjs';

export const KEEP_TEXT_MS = 30 * 86_400_000;
export const KEEP_ROW_MS = 365 * 86_400_000;
export const MAX_PENDING = 1000;
export const TRIES = 3;

export function migrateInbox(db) {
  db.exec(`
  CREATE TABLE IF NOT EXISTS inbox_records (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    connector TEXT NOT NULL,
    source_id TEXT NOT NULL,
    version TEXT NOT NULL,
    kind TEXT NOT NULL DEFAULT 'other',
    title TEXT NOT NULL DEFAULT '',
    author TEXT NOT NULL DEFAULT '',
    url TEXT NOT NULL DEFAULT '',
    thread TEXT NOT NULL DEFAULT '',
    at INTEGER,
    text TEXT NOT NULL DEFAULT '',
    context TEXT,
    more TEXT NOT NULL DEFAULT '',
    truncated INTEGER NOT NULL DEFAULT 0,
    collected_at INTEGER NOT NULL,
    run_id INTEGER,
    state TEXT NOT NULL DEFAULT 'new' CHECK (state IN ('new','done','let_go','dropped')),
    verdict TEXT CHECK (verdict IN ('issue','note','ignore')),
    issue_id INTEGER REFERENCES issues(id) ON DELETE SET NULL,
    reason TEXT NOT NULL DEFAULT '',
    judged_at INTEGER,
    tries INTEGER NOT NULL DEFAULT 0,
    cleared INTEGER NOT NULL DEFAULT 0,
    UNIQUE (connector, source_id, version)
  );
  CREATE INDEX IF NOT EXISTS inbox_pending ON inbox_records(connector, id) WHERE state = 'new';
  CREATE INDEX IF NOT EXISTS inbox_thread ON inbox_records(connector, thread, id) WHERE thread <> '';
  CREATE INDEX IF NOT EXISTS inbox_issue ON inbox_records(issue_id) WHERE issue_id IS NOT NULL;
  CREATE INDEX IF NOT EXISTS inbox_judged ON inbox_records(judged_at) WHERE state <> 'new';
  -- Words are split by the application (segment.mjs); rowid is the record id; contentless, so the text is not stored twice.
  CREATE VIRTUAL TABLE IF NOT EXISTS inbox_fts USING fts5(title, text, author, content = '', contentless_delete = 1, tokenize = 'unicode61 remove_diacritics 2');
  CREATE TABLE IF NOT EXISTS collect_runs (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    connector TEXT NOT NULL,
    started_at INTEGER NOT NULL,
    finished_at INTEGER,
    ok INTEGER,
    added INTEGER NOT NULL DEFAULT 0,
    seen INTEGER NOT NULL DEFAULT 0,
    rejected INTEGER NOT NULL DEFAULT 0,
    created INTEGER NOT NULL DEFAULT 0,
    error TEXT,
    notes_changed INTEGER NOT NULL DEFAULT 0
  );
  CREATE INDEX IF NOT EXISTS collect_runs_connector ON collect_runs(connector, id);
  `);
}

/** The pre-check of a collector (collectors/probe.mjs): what its command said when the collector last collected, and `skipped`, a run it made unnecessary. Not a numbered step (issues/schema.mjs `migrate`). */
export const hasInboxProbes = (db) => Boolean(db.prepare("SELECT 1 FROM pragma_table_info('collect_runs') WHERE name = 'skipped'").get()
  && db.prepare("SELECT 1 FROM sqlite_schema WHERE type = 'table' AND name = 'probe_state'").get());

export function addInboxProbes(db) {
  db.exec(`CREATE TABLE IF NOT EXISTS probe_state (
    connector TEXT PRIMARY KEY,
    command TEXT NOT NULL,
    hash TEXT NOT NULL,
    output TEXT NOT NULL
  )`);
  if (!db.prepare("SELECT 1 FROM pragma_table_info('collect_runs') WHERE name = 'skipped'").get()) db.exec('ALTER TABLE collect_runs ADD COLUMN skipped INTEGER NOT NULL DEFAULT 0');
}

/** The owner's marks on a record. Safe to run twice (ALTER TABLE is not). */
export function migrateInboxOwner(db) {
  const columns = new Set(db.prepare('PRAGMA table_info(inbox_records)').all().map((column) => column.name));
  if (!columns.has('by_owner')) db.exec('ALTER TABLE inbox_records ADD COLUMN by_owner INTEGER NOT NULL DEFAULT 0');
}

/** The owner's two newer marks: `done_at` (dealt with, no issue needed) and `deleted_at` (wrong: in no list, the row kept against being collected again). Safe to run twice. */
export function migrateInboxMarks(db) {
  const columns = new Set(db.prepare('PRAGMA table_info(inbox_records)').all().map((column) => column.name));
  if (!columns.has('done_at')) db.exec('ALTER TABLE inbox_records ADD COLUMN done_at INTEGER');
  if (!columns.has('deleted_at')) db.exec('ALTER TABLE inbox_records ADD COLUMN deleted_at INTEGER');
}

/** What a collection says of a record and of the owner: `to_me` (is it meant for them), `handled` (is it dealt with), and `me` of a run. Safe to run twice. */
export function migrateInboxSignals(db) {
  const columns = (table) => new Set(db.prepare(`PRAGMA table_info(${table})`).all().map((column) => column.name));
  const records = columns('inbox_records');
  if (!records.has('to_me')) db.exec('ALTER TABLE inbox_records ADD COLUMN to_me INTEGER');
  if (!records.has('handled')) db.exec('ALTER TABLE inbox_records ADD COLUMN handled INTEGER');
  if (!columns('collect_runs').has('me')) db.exec('ALTER TABLE collect_runs ADD COLUMN me TEXT');
}

/** What is unread (owner, 2026-11-21: "已处理的消息直接清除未读状态"): content nobody has read, on a record that is neither deleted nor handled (handled = it has an issue, or the owner's mark).
 * One condition for the badge, the partial index and the row's own flag (`view`), so that they cannot disagree. */
const UNREAD = 'deleted_at IS NULL AND done_at IS NULL AND issue_id IS NULL AND read_revision < revision';

/** Read receipts. Earlier versions kept no reading history: initialize one content baseline without backfilling historical badges.
 * This is applied once to all existing rows. A handled record carries no unread state (the index, the count and the flag leave it out),
 * so one that was handled before anybody read it stops counting with no data written. */
export function migrateInboxReads(db) {
  const columns = new Set(db.prepare('PRAGMA table_info(inbox_records)').all().map((column) => column.name));
  if (!columns.has('revision')) db.exec('ALTER TABLE inbox_records ADD COLUMN revision INTEGER NOT NULL DEFAULT 1');
  if (!columns.has('read_revision')) {
    db.exec('ALTER TABLE inbox_records ADD COLUMN read_revision INTEGER NOT NULL DEFAULT 0');
    db.exec('UPDATE inbox_records SET read_revision = revision');
  }
  db.exec('DROP INDEX IF EXISTS inbox_unread'); // the first version of the index, which also held the handled rows
  db.exec(`CREATE INDEX IF NOT EXISTS inbox_unread_open ON inbox_records(id) WHERE ${UNREAD}`);
}

// What the widget's tabs hold. A row with an issue is handled, whoever decided it, and so is one the owner marked handled; one without is waiting.
// A row the owner deleted is in none of them.
const OPEN = 'done_at IS NULL AND deleted_at IS NULL'; // the owner has not put a mark on it
const TABS = Object.freeze({
  todo: `issue_id IS NULL AND ${OPEN}`,
  done: 'deleted_at IS NULL AND (issue_id IS NOT NULL OR done_at IS NOT NULL)',
});
const SHOWN_AT = 'COALESCE(at, collected_at)'; // the time the row shows: its own, else when it was collected

const COLUMNS = 'id, connector, source_id, version, kind, title, author, url, thread, at, text, context, more, truncated, collected_at, state, verdict, issue_id, reason, judged_at, tries, cleared, done_at, deleted_at, by_owner, to_me, handled, revision, read_revision';
const LIGHT = 'id, connector, source_id, version, kind, title, author, url, thread, at, truncated, collected_at, state, verdict, issue_id, reason, judged_at, cleared, done_at, deleted_at, by_owner, to_me, handled, revision, read_revision';

const json = (text) => {
  try {
    const value = JSON.parse(text);
    return Array.isArray(value) ? value : [];
  } catch {
    return [];
  }
};

const view = (row) => row ? ({
  id: row.id, ref: `r${row.id}`, connector: row.connector, sourceId: row.source_id, version: row.version, kind: row.kind, title: row.title,
  from: row.author, url: row.url, thread: row.thread, at: row.at, collectedAt: row.collected_at, state: row.state, verdict: row.verdict,
  issueId: row.issue_id, reason: row.reason, judgedAt: row.judged_at, truncated: Boolean(row.truncated), cleared: Boolean(row.cleared),
  doneAt: row.done_at ?? null, deletedAt: row.deleted_at ?? null, byOwner: Boolean(row.by_owner),
  toMe: row.to_me == null ? null : Boolean(row.to_me), handled: row.handled == null ? null : Boolean(row.handled),
  revision: row.revision, unread: row.read_revision < row.revision && row.deleted_at == null && row.done_at == null && row.issue_id == null, // the same condition as UNREAD
  ...('text' in row ? { text: row.text, context: json(row.context), more: row.more } : {}),
}) : null;

export function createInbox(db, { now = Date.now } = {}) {
  const statements = new Map();
  const listeners = new Set();
  const track = (write, changed = Boolean) => (...args) => {
    const result = write(...args);
    if (listeners.size && changed(result)) for (const listener of listeners) {
      try { listener(); } catch { /* A notification cannot fail a committed inbox write. */ }
    }
    return result;
  };
  const sql = (text) => {
    let statement = statements.get(text);
    if (!statement) statements.set(text, statement = db.prepare(text));
    return statement;
  };
  const transaction = (work) => {
    if (db.isTransaction) return work();
    db.exec('BEGIN IMMEDIATE');
    try {
      const result = work();
      db.exec('COMMIT');
      return result;
    } catch (error) {
      if (db.isTransaction) db.exec('ROLLBACK');
      throw error;
    }
  };
  const indexed = (record) => [segment(record.title), segment(record.text), segment(record.author)];

  /**
   * An item given again with `update` (see `ingest`): the row it changes is the newest one of that item's id that is not deleted, else the newest of its conversation (`thread:<thread>`). Returns the row after the change, 'same' when nothing differs, or null when
   * the inbox has no such item. A row whose text was cleared (`prune`) keeps it cleared: only the fields that are not text change.
   */
  function change(connector, record) {
    const find = (sourceId) => sql(`SELECT ${COLUMNS} FROM inbox_records WHERE connector = ? AND deleted_at IS NULL AND source_id = ? ORDER BY id DESC LIMIT 1`).get(connector, sourceId);
    const row = find(record.sourceId) ?? (record.thread ? find(`thread:${record.thread}`) : undefined); // the item's own id first, else the conversation it is in
    if (!row) return null;
    const { changes } = record;
    const set = [];
    const values = [];
    const put = (column, value, before) => {
      if (value === undefined || value === before) return false;
      set.push(`${column} = ?`);
      values.push(value);
      return true;
    };
    const titled = put('title', changes.title, row.title);
    const named = put('author', changes.author, row.author);
    put('url', changes.url, row.url);
    put('at', changes.at, row.at);
    put('more', changes.more, row.more);
    let worded = false;
    if (!row.cleared) {
      worded = put('text', changes.text, row.text);
      if (worded) put('truncated', record.truncated ? 1 : 0, row.truncated);
      put('context', changes.context ? JSON.stringify(changes.context) : undefined, row.context);
    }
    if (!set.length) return 'same';
    if (titled || worded) set.push('revision = revision + 1');
    sql(`UPDATE inbox_records SET ${set.join(', ')} WHERE id = ?`).run(...values, row.id);
    if (titled || named || worded) {
      const kept = sql('SELECT title, text, author FROM inbox_records WHERE id = ?').get(row.id);
      sql('DELETE FROM inbox_fts WHERE rowid = ?').run(row.id);
      sql('INSERT INTO inbox_fts (rowid, title, text, author) VALUES (?,?,?,?)').run(row.id, ...indexed(kept));
    }
    return view(sql(`SELECT ${COLUMNS} FROM inbox_records WHERE id = ?`).get(row.id));
  }

  function ingest(connector, records, { runId = null } = {}) {
    const added = [];
    const updated = [];
    const changes = [];
    let seen = 0;
    let missed = 0;
    const at = now();
    const signal = (value) => (value === true ? 1 : value === false ? 0 : null);
    const exists = (sourceId) => sql('SELECT 1 FROM inbox_records WHERE connector = ? AND source_id = ? LIMIT 1').get(connector, sourceId);
    transaction(() => {
      for (const incoming of records) {
        // Older versions replaced some source IDs with a hash. Keep those rows' identity when their original ID is collected again.
        const legacy = `ref-${createHash('sha256').update(incoming.sourceId).digest('hex').slice(0, 16)}`;
        const record = !exists(incoming.sourceId) && exists(legacy) ? { ...incoming, sourceId: legacy } : incoming;
        if (record.update) {
          changes.push(record);
          continue;
        }
        // Looked up first: an insert that is ignored would still use up a record number (AUTOINCREMENT), and the numbers are what the model answers with.
        if (sql('SELECT 1 FROM inbox_records WHERE connector = ? AND source_id = ? AND version = ?').get(connector, record.sourceId, record.version)) {
          seen++;
          continue;
        }
        // The talk of a conversation goes on in the row that waits for the owner; once the owner has dealt with it (handled it, shared it), new talk is a new row.
        const open = record.conversation
          ? sql(`SELECT id, text, author, to_me, truncated FROM inbox_records WHERE connector = ? AND source_id = ? AND state = 'new' AND issue_id IS NULL AND ${OPEN} ORDER BY id DESC LIMIT 1`).get(connector, record.sourceId)
          : null;
        if (open) {
          const more = addMessages(open.text, record.text);
          if (!more.added) {
            seen++;
            continue;
          }
          const names = [...new Set([...open.author.split('、'), ...(record.author ?? '').split('、')].filter(Boolean))].join('、').slice(0, 200);
          const toMe = open.to_me === 1 || record.toMe === true ? 1 : open.to_me === 0 || record.toMe === false ? 0 : null;
          sql('UPDATE inbox_records SET version = ?, title = ?, author = ?, url = ?, at = ?, text = ?, more = ?, truncated = ?, collected_at = ?, run_id = ?, to_me = ?, handled = ?, revision = revision + 1 WHERE id = ?')
            .run(record.version, record.title, names, record.url, record.at, more.text, record.more ?? '', open.truncated || more.cut || record.truncated ? 1 : 0, at, runId, toMe, signal(record.handled), open.id);
          sql('DELETE FROM inbox_fts WHERE rowid = ?').run(open.id);
          sql('INSERT INTO inbox_fts (rowid, title, text, author) VALUES (?,?,?,?)').run(open.id, ...indexed({ ...record, author: names, text: more.text }));
          updated.push(view(sql(`SELECT ${COLUMNS} FROM inbox_records WHERE id = ?`).get(open.id)));
          continue;
        }
        const result = sql(`INSERT INTO inbox_records (connector, source_id, version, kind, title, author, url, thread, at, text, context, more, truncated, collected_at, run_id, to_me, handled)
          VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`)
          .run(connector, record.sourceId, record.version, record.kind, record.title, record.author ?? '', record.url, record.thread, record.at,
            record.text, record.context?.length ? JSON.stringify(record.context) : null, record.more ?? '', record.truncated ? 1 : 0, at, runId,
            signal(record.toMe), signal(record.handled));
        const id = Number(result.lastInsertRowid);
        sql('INSERT INTO inbox_fts (rowid, title, text, author) VALUES (?,?,?,?)').run(id, ...indexed(record));
        added.push(view(sql(`SELECT ${COLUMNS} FROM inbox_records WHERE id = ?`).get(id)));
      }
      // Last, so that an answer that brings the talk of a thread and also says what changed of its item ends with what it said of the item.
      for (const record of changes) {
        const done = change(connector, record);
        if (done === null) missed++;
        else if (done === 'same') seen++;
        else {
          // a row the talk went on in a moment ago is one row that changed, not two
          const place = updated.findIndex((row) => row.id === done.id);
          if (place >= 0) updated[place] = done;
          else updated.push(done);
        }
      }
      // More waiting than there is room for: the oldest are given up, so that a model that is down for a week does not make a backlog.
      const extra = sql(`SELECT COUNT(*) AS n FROM inbox_records WHERE connector = ? AND state = 'new' AND ${OPEN}`).get(connector).n - MAX_PENDING;
      if (extra > 0) sql(`UPDATE inbox_records SET state = 'dropped', judged_at = ? WHERE id IN (SELECT id FROM inbox_records WHERE connector = ? AND state = 'new' AND ${OPEN} ORDER BY id LIMIT ?)`).run(at, connector, extra);
    });
    return { added, updated, seen, missed };
  }

  /**
   * What a session read around one record, when the owner asked for more of its context (the Collector's button): for a row that is a conversation, the messages of that talk come into its text, in the order
   * of their times and each once; for any other row, the context the session read becomes its `context`. It is that row, whatever its state: nothing is added and no row is made.
   * `records` come from normalizeRecords. -> { outcome, added }
   */
  function addContext(id, given) {
    const records = given.filter((record) => !record.update); // an answer that says `update` is not what was asked for
    const row = sql(`SELECT ${COLUMNS} FROM inbox_records WHERE id = ? AND deleted_at IS NULL`).get(id);
    if (!row) return { outcome: 'needs_clarification', code: 'unknown_record', message: 'There is no record with that number.' };
    let added = 0;
    transaction(() => {
      if (row.source_id.startsWith('thread:')) {
        const talks = records.filter((record) => record.conversation);
        const talk = talks.find((record) => record.sourceId === row.source_id) ?? (talks.length === 1 ? talks[0] : null);
        const merged = talk ? mergeMessages(row.text, talk.text) : null;
        if (!merged?.added) return;
        sql('UPDATE inbox_records SET text = ?, truncated = ? WHERE id = ?').run(merged.text, row.truncated || merged.cut ? 1 : 0, row.id);
        sql('DELETE FROM inbox_fts WHERE rowid = ?').run(row.id);
        sql('INSERT INTO inbox_fts (rowid, title, text, author) VALUES (?,?,?,?)').run(row.id, ...indexed({ title: row.title, text: merged.text, author: row.author }));
        added = merged.added;
        return;
      }
      const same = records.find((record) => record.sourceId === row.source_id) ?? records[0];
      const context = same?.context ?? [];
      if (!context.length) return;
      sql('UPDATE inbox_records SET context = ? WHERE id = ?').run(JSON.stringify(context), row.id);
      added = context.length;
    });
    return { outcome: 'success', added };
  }

  /**
   * Gives the rows that were kept without a title the first words of what they say (`titleFromText`; the session left the title out of some records before the answer was checked for it,
   * and the Collector showed them as blank rows: 135, 136, 149), and puts them in the word index again. A row whose text is gone (`prune`) has nothing to say and stays as it is.
   * Safe to run twice. -> the number of rows given a title
   */
  function repairTitles() {
    const blank = sql("SELECT id, text, author FROM inbox_records WHERE trim(title) = '' AND trim(text) <> ''").all();
    let filled = 0;
    transaction(() => {
      for (const row of blank) {
        const title = titleFromText(newestSaid(row.text));
        if (!title) continue;
        sql('UPDATE inbox_records SET title = ? WHERE id = ?').run(title, row.id);
        sql('DELETE FROM inbox_fts WHERE rowid = ?').run(row.id);
        sql('INSERT INTO inbox_fts (rowid, title, text, author) VALUES (?,?,?,?)').run(row.id, ...indexed({ title, text: row.text, author: row.author }));
        filled++;
      }
    });
    return filled;
  }

  /** Explicit owner edits preserve source identity, deduplication, handling marks and issue associations. */
  function update(id, patch) {
    if (!patch || typeof patch !== 'object' || Array.isArray(patch) || !Object.keys(patch).length
      || Object.keys(patch).some((key) => !['title', 'text'].includes(key))
      || patch.title !== undefined && (typeof patch.title !== 'string' || !patch.title.trim() || patch.title.length > 300)
      || patch.text !== undefined && (typeof patch.text !== 'string' || patch.text.length > 60_000)) {
      return { outcome: 'needs_clarification', code: 'invalid_patch' };
    }
    return transaction(() => {
      const got = get(id);
      if (!got || got.record.deletedAt !== null) return { outcome: 'needs_clarification', code: 'unknown_record' };
      const before = got.record;
      const title = patch.title?.trim() ?? before.title;
      const text = patch.text ?? before.text;
      if (title === before.title && text === before.text) return { outcome: 'no_op', record: before };
      sql('UPDATE inbox_records SET title = ?, text = ? WHERE id = ?').run(title, text, before.id);
      sql('DELETE FROM inbox_fts WHERE rowid = ?').run(before.id);
      sql('INSERT INTO inbox_fts (rowid, title, text, author) VALUES (?,?,?,?)').run(before.id, ...indexed({ title, text, author: before.from }));
      return { outcome: 'success', record: get(before.id).record };
    });
  }

  function known(row) {
    const same = sql("SELECT issue_id AS issueId, verdict FROM inbox_records WHERE connector = ? AND source_id = ? AND state = 'done' AND id <> ? ORDER BY id DESC LIMIT 1").get(row.connector, row.source_id, row.id);
    if (same) return { ...same, where: 'source' };
    if (!row.thread) return null;
    const thread = sql("SELECT issue_id AS issueId, verdict FROM inbox_records WHERE connector = ? AND thread = ? AND issue_id IS NOT NULL AND id <> ? ORDER BY id DESC LIMIT 1").get(row.connector, row.thread, row.id);
    return thread ? { ...thread, where: 'thread' } : null;
  }

  function pending(connector, limit = 20) {
    return sql(`SELECT ${COLUMNS} FROM inbox_records WHERE connector = ? AND state = 'new' AND ${OPEN} ORDER BY id LIMIT ?`).all(connector, limit).map((row) => ({ ...view(row), known: known(row) }));
  }

  const waiting = (connector) => sql(`SELECT COUNT(*) AS n FROM inbox_records WHERE connector = ? AND state = 'new' AND ${OPEN}`).get(connector).n;

  function judge(id, { verdict, issueId = null, reason = '' }) {
    return sql(`UPDATE inbox_records SET state = 'done', verdict = ?, issue_id = ?, reason = ?, judged_at = ? WHERE id = ? AND state = 'new' AND ${OPEN}`)
      .run(verdict, issueId, String(reason).slice(0, 500), now(), id).changes === 1;
  }

  function fail(id) {
    const row = sql(`SELECT tries FROM inbox_records WHERE id = ? AND state = 'new' AND ${OPEN}`).get(id);
    if (!row) return false;
    const tries = row.tries + 1;
    if (tries >= TRIES) {
      sql("UPDATE inbox_records SET state = 'let_go', tries = ?, judged_at = ? WHERE id = ?").run(tries, now(), id);
      return true;
    }
    sql('UPDATE inbox_records SET tries = ? WHERE id = ?').run(tries, id);
    return false;
  }

  const issueFor = (connector, sourceId) => sql("SELECT issue_id AS id FROM inbox_records WHERE connector = ? AND source_id = ? AND verdict = 'issue' AND issue_id IS NOT NULL ORDER BY id LIMIT 1").get(connector, sourceId)?.id ?? null;

  function list({ connector, state, thread, issue, since, limit = 50, cursor } = {}) {
    const where = ['deleted_at IS NULL'];
    const params = [];
    if (connector) { where.push('connector = ?'); params.push(String(connector)); }
    if (state) { where.push('state = ?'); params.push(String(state)); }
    if (thread) { where.push('thread = ?'); params.push(String(thread)); }
    if (Number.isSafeInteger(issue)) { where.push('issue_id = ?'); params.push(issue); }
    if (Number.isFinite(since)) { where.push('collected_at >= ?'); params.push(since); }
    const before = Number.isSafeInteger(cursor) ? cursor : null;
    if (before !== null) { where.push('id < ?'); params.push(before); }
    const size = Math.max(1, Math.min(200, Number.isSafeInteger(limit) ? limit : 50));
    const rows = sql(`SELECT ${LIGHT} FROM inbox_records WHERE ${where.join(' AND ')} ORDER BY id DESC LIMIT ?`).all(...params, size + 1);
    return { items: rows.slice(0, size).map(view), nextCursor: rows.length > size ? rows[size - 1].id : null };
  }

  /** What a full-text query matches: `connector` is an id or a list of ids, `tab` ('todo' | 'done') keeps only the rows that tab holds. Null when the query has no usable word. */
  function matching(query, { connector, tab } = {}) {
    const match = matchQuery(query);
    if (!match) return null;
    const where = ['inbox_fts MATCH ?', 'r.deleted_at IS NULL'];
    const params = [match];
    const ids = [connector].flat().filter((id) => typeof id === 'string' && id);
    if (ids.length) { where.push(`r.connector IN (${ids.map(() => '?').join(', ')})`); params.push(...ids); }
    if (Object.hasOwn(TABS, tab)) where.push(`(${TABS[tab]})`); // the FTS table has no column of these names, so they need no prefix
    return { where: where.join(' AND '), params };
  }

  /** `text: true` brings each row's text along (the search page cuts a line of it); the other callers get the light view. */
  function search(query, { connector, tab, limit = 20, text = false } = {}) {
    const found = matching(query, { connector, tab });
    if (!found) return [];
    const size = Math.max(1, Math.min(100, Number.isSafeInteger(limit) ? limit : 20));
    const columns = `${LIGHT.split(', ').map((c) => `r.${c}`).join(', ')}${text ? ', r.text' : ''}`;
    return sql(`SELECT ${columns} FROM inbox_fts f JOIN inbox_records r ON r.id = f.rowid WHERE ${found.where} ORDER BY rank LIMIT ?`).all(...found.params, size).map(view);
  }

  /** How many rows `search` would find with no limit. */
  function countMatches(query, options = {}) {
    const found = matching(query, options);
    return found ? sql(`SELECT COUNT(*) AS n FROM inbox_fts f JOIN inbox_records r ON r.id = f.rowid WHERE ${found.where}`).get(...found.params).n : 0;
  }

  function get(id, { around = 4, summary = false } = {}) {
    const number = typeof id === 'string' ? Number(id.replace(/^r/i, '')) : id;
    if (!Number.isSafeInteger(number)) return null;
    const row = sql(`SELECT ${summary ? LIGHT : COLUMNS} FROM inbox_records WHERE id = ?`).get(number);
    if (!row) return null;
    const thread = !summary && around > 0 && row.thread
      ? sql(`SELECT ${LIGHT} FROM inbox_records WHERE connector = ? AND thread = ? AND id <> ? ORDER BY ABS(id - ?) LIMIT ?`).all(row.connector, row.thread, row.id, row.id, Math.max(0, Math.min(20, around))).map(view).sort((a, b) => a.id - b.id)
      : [];
    return { record: view(row), thread };
  }

  const forIssue = (issueId) => sql(`SELECT ${COLUMNS} FROM inbox_records WHERE issue_id = ? ORDER BY id`).all(issueId).map(view);

  // A stale detail can acknowledge only the revision it actually displayed.
  // Listing, forwarding and completing context never call this. Handling does not either: a handled record carries no unread state
  // (`UNREAD`), and `done` / `link` also bring `read_revision` up to date so that a restored record stays read.
  const read = (id, revision) => sql(`UPDATE inbox_records SET read_revision = ?
    WHERE id = ? AND deleted_at IS NULL AND read_revision < ? AND revision >= ?`)
    .run(revision, id, revision, revision).changes === 1;
  const unreadCount = () => sql(`SELECT COUNT(*) AS n FROM inbox_records WHERE ${UNREAD}`).get().n;
  const tabCount = (tab) => sql(`SELECT COUNT(*) AS n FROM inbox_records WHERE ${Object.hasOwn(TABS, tab) ? TABS[tab] : TABS.todo}`).get().n;

  function prune() {
    const at = now();
    return transaction(() => {
      const settled = "(state <> 'new' OR done_at IS NOT NULL OR deleted_at IS NOT NULL) AND issue_id IS NULL"; // judged, or dealt with by the owner
      const settledAt = 'COALESCE(judged_at, done_at, deleted_at)';
      const old = sql(`SELECT id FROM inbox_records WHERE cleared = 0 AND ${settled} AND ${settledAt} < ?`).all(at - KEEP_TEXT_MS);
      for (const { id } of old) sql('DELETE FROM inbox_fts WHERE rowid = ?').run(id);
      for (const { id } of old) sql("UPDATE inbox_records SET text = '', context = NULL, more = '', cleared = 1 WHERE id = ?").run(id);
      const gone = sql(`SELECT id FROM inbox_records WHERE ${settled} AND ${settledAt} < ?`).all(at - KEEP_ROW_MS);
      for (const { id } of gone) sql('DELETE FROM inbox_fts WHERE rowid = ?').run(id);
      for (const { id } of gone) sql('DELETE FROM inbox_records WHERE id = ?').run(id);
      return { cleared: old.length, deleted: gone.length };
    });
  }

  /** A collector was removed (owner, 2026-11-10): what it brought and nobody dealt with has no collector and no owner's mark, so it goes. The marked rows are the owner's record. */
  function dropUntouched(connector) {
    return transaction(() => {
      const gone = sql(`SELECT id FROM inbox_records WHERE connector = ? AND ${TABS.todo}`).all(connector);
      for (const { id } of gone) sql('DELETE FROM inbox_fts WHERE rowid = ?').run(id);
      for (const { id } of gone) sql('DELETE FROM inbox_records WHERE id = ?').run(id);
      return gone.length;
    });
  }

  /** The widget's list. `connector` is a list of ids, `since` the earliest time shown; `cursor` is the nextCursor of the page before. */
  function browse({ tab = 'todo', connector, since, limit = 50, cursor } = {}) {
    const base = Object.hasOwn(TABS, tab) ? TABS[tab] : TABS.todo;
    const where = [base];
    const params = [];
    const ids = Array.isArray(connector) ? connector.filter((id) => typeof id === 'string' && id) : [];
    if (ids.length) { where.push(`connector IN (${ids.map(() => '?').join(', ')})`); params.push(...ids); }
    if (Number.isFinite(since)) { where.push(`${SHOWN_AT} >= ?`); params.push(since); }
    const after = /^(-?\d+):(\d+)$/.exec(String(cursor ?? ''));
    if (after) { where.push(`(${SHOWN_AT} < ? OR (${SHOWN_AT} = ? AND id < ?))`); params.push(Number(after[1]), Number(after[1]), Number(after[2])); }
    const size = Math.max(1, Math.min(200, Number.isSafeInteger(limit) ? limit : 50));
    const rows = sql(`SELECT ${LIGHT}, ${SHOWN_AT} AS shown_at FROM inbox_records WHERE ${where.join(' AND ')} ORDER BY shown_at DESC, id DESC LIMIT ?`).all(...params, size + 1);
    const facets = sql(`SELECT connector AS key, COUNT(*) AS count FROM inbox_records WHERE ${base} GROUP BY connector ORDER BY count DESC, connector`).all();
    return { items: rows.slice(0, size).map(view), nextCursor: rows.length > size ? `${rows[size - 1].shown_at}:${rows[size - 1].id}` : null, facets: { connector: facets } };
  }

  /** The owner dealt with it themselves and needs no issue for it: it is handled, and handled is read. Only a row that has no issue; true when it changed. */
  const done = (id) => sql('UPDATE inbox_records SET done_at = ?, read_revision = revision WHERE id = ? AND issue_id IS NULL AND done_at IS NULL AND deleted_at IS NULL').run(now(), id).changes === 1;
  /** The row was wrong. It leaves every list but stays in the table, so that the same message is not collected into a new row. */
  const remove = (id) => sql('UPDATE inbox_records SET deleted_at = ? WHERE id = ? AND issue_id IS NULL AND deleted_at IS NULL').run(now(), id).changes === 1;
  /**
   * Takes the owner's mark off. A deleted row is back where it was (its other mark was kept); a handled row, with no issue, is waiting again; a
   * row shared or made into an issue by mistake (owner, 2026-12-03) is unlinked and waiting again too, its judgement cleared — the issue it was
   * shared to keeps its own note of it (`issues.log`): restore only touches this row, not what another issue already has.
   */
  const restore = (id) => transaction(() => {
    if (sql('UPDATE inbox_records SET deleted_at = NULL WHERE id = ? AND deleted_at IS NOT NULL').run(id).changes === 1) return true;
    if (sql('UPDATE inbox_records SET done_at = NULL WHERE id = ? AND issue_id IS NULL AND done_at IS NOT NULL').run(id).changes === 1) return true;
    return sql("UPDATE inbox_records SET state = 'new', verdict = NULL, issue_id = NULL, reason = '', judged_at = NULL, done_at = NULL, by_owner = 0 WHERE id = ? AND issue_id IS NOT NULL")
      .run(id).changes === 1;
  });

  /** The owner made an issue of the row (verdict 'issue') or shared it to one (verdict 'note'): it is handled (and so read), and it is theirs. */
  const link = (id, { issueId, verdict }) => sql("UPDATE inbox_records SET state = 'done', verdict = ?, issue_id = ?, reason = '', judged_at = COALESCE(judged_at, ?), by_owner = 1, read_revision = revision WHERE id = ?")
    .run(verdict, issueId, now(), id).changes === 1;

  const startRun = (connector, at = now()) => Number(sql('INSERT INTO collect_runs (connector, started_at) VALUES (?, ?)').run(connector, at).lastInsertRowid);
  const meOf = (text) => {
    try {
      const value = JSON.parse(text ?? 'null');
      return value && typeof value === 'object' && (value.name || value.id) ? { name: String(value.name ?? ''), id: String(value.id ?? '') } : null;
    } catch { return null; }
  };
  const finishRun = (runId, { ok, added = 0, seen = 0, rejected = 0, created = 0, error = null, notesChanged = false, me = null, skipped = false }) => {
    sql('UPDATE collect_runs SET finished_at = ?, ok = ?, added = ?, seen = ?, rejected = ?, created = ?, error = ?, notes_changed = ?, me = ?, skipped = ? WHERE id = ?')
      .run(now(), ok ? 1 : 0, added, seen, rejected, created, error ? String(error).slice(0, 500) : null, notesChanged ? 1 : 0, me ? JSON.stringify(me) : null, skipped ? 1 : 0, runId);
  };
  const runView = (row) => row ? ({ id: row.id, connector: row.connector, startedAt: row.started_at, finishedAt: row.finished_at, ok: row.ok === null ? null : Boolean(row.ok), added: row.added, seen: row.seen, rejected: row.rejected, created: row.created, error: row.error, notesChanged: Boolean(row.notes_changed), me: meOf(row.me), skipped: Boolean(row.skipped) }) : null;
  const lastRun = (connector) => runView(sql('SELECT * FROM collect_runs WHERE connector = ? ORDER BY id DESC LIMIT 1').get(connector));
  const lastFinished = (connector) => runView(sql('SELECT * FROM collect_runs WHERE connector = ? AND finished_at IS NOT NULL ORDER BY id DESC LIMIT 1').get(connector));
  /** The last collection of the connector that finished well: where `since` comes from. A run that the pre-check skipped collected nothing, so it is not one. */
  const lastGood = (connector) => runView(sql('SELECT * FROM collect_runs WHERE connector = ? AND ok = 1 AND skipped = 0 ORDER BY id DESC LIMIT 1').get(connector));
  /** What the pre-check command of the connector said at its last successful collection, when it was that command: { hash, output } | null. */
  const probeState = (connector, command) => {
    const row = sql('SELECT command, hash, output FROM probe_state WHERE connector = ?').get(connector);
    return row && row.command === command ? { hash: row.hash, output: row.output } : null;
  };
  const keepProbe = (connector, command, { hash, output }) => {
    sql('INSERT INTO probe_state (connector, command, hash, output) VALUES (?, ?, ?, ?) ON CONFLICT(connector) DO UPDATE SET command = excluded.command, hash = excluded.hash, output = excluded.output')
      .run(connector, command, hash, output);
  };
  const dropProbe = (connector) => { sql('DELETE FROM probe_state WHERE connector = ?').run(connector); };
  /** Who the owner is on this source, from the latest collection that named them. */
  const lastMe = (connector) => meOf(sql("SELECT me FROM collect_runs WHERE connector = ? AND me IS NOT NULL ORDER BY id DESC LIMIT 1").get(connector)?.me);
  const lastStarted = (connector) => sql('SELECT MAX(started_at) AS at FROM collect_runs WHERE connector = ?').get(connector)?.at ?? null;

  return {
    onChange(listener) {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    ingest: track(ingest, ({ added, updated }) => added.length + updated.length > 0),
    repairTitles: track(repairTitles),
    update: track(update, (result) => result.outcome === 'success'),
    judge: track(judge), fail: track(fail), read: track(read),
    prune: track(prune, (result) => result.deleted > 0), dropUntouched: track(dropUntouched),
    done: track(done), remove: track(remove), restore: track(restore), link: track(link),
    addContext, pending, waiting, issueFor, list, search, countMatches, get, forIssue, unreadCount, tabCount, browse,
    startRun, finishRun, lastRun, lastFinished, lastGood, lastStarted, lastMe, probeState, keepProbe, dropProbe,
  };
}
