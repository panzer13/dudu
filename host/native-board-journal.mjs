import { chmodSync, mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';

/** The rows and the revisions they describe commit together before a cursor is sent. */
export function openBoardJournal(folder) {
  if (!folder) return undefined;
  const directory = join(folder, 'board-sync');
  mkdirSync(directory, { recursive: true, mode: 0o700 });
  const filename = join(directory, 'v1.db');
  const db = new DatabaseSync(filename);
  chmodSync(filename, 0o600);
  try {
    db.exec(`
      PRAGMA journal_mode = WAL;
      PRAGMA busy_timeout = 100;
      CREATE TABLE IF NOT EXISTS streams (
        key TEXT PRIMARY KEY, id TEXT NOT NULL, sequence INTEGER NOT NULL,
        metadata TEXT NOT NULL, ordering TEXT NOT NULL
      ) WITHOUT ROWID;
      CREATE TABLE IF NOT EXISTS rows (
        stream TEXT NOT NULL, id TEXT NOT NULL, json TEXT NOT NULL,
        PRIMARY KEY (stream, id)
      ) WITHOUT ROWID;
      CREATE TABLE IF NOT EXISTS changes (
        stream TEXT NOT NULL, sequence INTEGER NOT NULL, json TEXT NOT NULL,
        PRIMARY KEY (stream, sequence)
      ) WITHOUT ROWID;
    `);
  } catch (error) {
    db.close();
    throw error;
  }

  const readState = db.prepare('SELECT id, sequence, metadata, ordering FROM streams WHERE key = ?');
  const readRows = db.prepare('SELECT id, json FROM rows WHERE stream = ?');
  const readChanges = db.prepare('SELECT json FROM changes WHERE stream = ? ORDER BY sequence');
  const writeState = db.prepare('INSERT OR REPLACE INTO streams VALUES (?, ?, ?, ?, ?)');
  const writeRow = db.prepare('INSERT OR REPLACE INTO rows VALUES (?, ?, ?)');
  const removeRow = db.prepare('DELETE FROM rows WHERE stream = ? AND id = ?');
  const writeChange = db.prepare('INSERT INTO changes VALUES (?, ?, ?)');
  const prune = db.prepare('DELETE FROM changes WHERE stream = ? AND sequence <= ?');

  return {
    load(key) {
      db.exec('BEGIN');
      try {
        const state = readState.get(key);
        if (!state) return undefined;
        const rows = { order: JSON.parse(state.ordering), json: new Map(readRows.all(key).map(({ id, json }) => [id, json])) };
        const history = readChanges.all(key).map(({ json }) => JSON.parse(json));
        return {
          id: state.id, sequence: state.sequence, metadata: JSON.parse(state.metadata), rows, history,
          bytes: history.reduce((bytes, change) => bytes + change.bytes, 0),
        };
      } finally {
        db.exec('ROLLBACK');
      }
    },
    save(key, stream, next, change) {
      const { sequence, rows, metadata, history } = next;
      db.exec('BEGIN IMMEDIATE');
      try {
        const stored = readState.get(key);
        if (stream.rows ? stored?.id !== stream.id || stored.sequence !== stream.sequence : stored) {
          throw new Error('The board stream has another writer');
        }
        writeState.run(key, stream.id, sequence, JSON.stringify(metadata), JSON.stringify(rows.order));
        for (const [id, json] of rows.json) {
          if (stream.rows?.json.get(id) !== json) writeRow.run(key, id, json);
        }
        for (const id of change?.delta.removed ?? []) removeRow.run(key, id);
        if (change) {
          writeChange.run(key, sequence, JSON.stringify(change));
          prune.run(key, sequence - history.length);
        }
        db.exec('COMMIT');
      } catch (error) {
        if (db.isTransaction) db.exec('ROLLBACK');
        throw error;
      }
    },
    close() { db.close(); },
  };
}
