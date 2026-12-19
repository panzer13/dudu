import { open } from 'node:fs/promises';
import { Buffer } from 'node:buffer';
import { isHumanPrompt } from './claude-store.mjs';

// The last message DSH already has from a Claude Code transcript, found by reading the file backwards from its end (2026-12-11). A transcript of
// a gigabyte is not read whole to synchronize it: DSH's own log names the last message it imported (its id is the message's uuid), and the search
// starts from the end of the file, one chunk at a time, until that record is met. Then the turn that record belongs to is where reading starts.
// The search is limited: it never reads further back than TAIL_LIMIT bytes, and then it says so instead of reading the rest.

export const TAIL_LIMIT = 32 * 1024 * 1024;
const CHUNK = 1024 * 1024;

function parse(line) {
  try { return JSON.parse(line); } catch { return undefined; }
}

/** Whether a line is the start of a human turn (a prompt the person wrote), the place a synchronization can begin from. */
function turnStartOf(line) {
  if (!line.includes('"type":"user"')) return undefined;
  const record = parse(line);
  return isHumanPrompt(record) ? record : undefined;
}

/**
 * Searches backwards for the record whose uuid is `uuid`, then for the human turn it belongs to. Result:
 * { found: true, offset, turnUuid, anchor: { uuid, kind, offset }, scanned }, or { found: false, reason, scanned } where reason is
 * `anchor-not-found` (not in the last TAIL_LIMIT bytes), or `turn-start-not-found` (the record is there but no prompt comes before it within the limit).
 * `offset` is the byte position of the start of the turn's line, which is where reading the rest of the transcript begins.
 */
export async function findClaudeAnchor({ file, uuid, limit = TAIL_LIMIT, chunk = CHUNK, signal }) {
  signal?.throwIfAborted();
  const handle = await open(file, 'r');
  try {
    const length = (await handle.stat()).size;
    let position = length;
    let pending = Buffer.alloc(0); // the beginning of a line that starts before the chunk just read
    let scanned = 0;
    let anchor;
    while (position > 0 && scanned < limit) {
      signal?.throwIfAborted();
      const start = Math.max(0, position - Math.min(chunk, limit - scanned));
      const size = position - start;
      const buffer = Buffer.alloc(size);
      await handle.read(buffer, 0, size, start);
      scanned += size;
      const data = Buffer.concat([buffer, pending]);
      let from = 0;
      if (start > 0) {
        const newline = data.indexOf(0x0a);
        if (newline === -1) { pending = data; position = start; continue; }
        pending = data.subarray(0, newline);
        from = newline + 1;
      } else pending = Buffer.alloc(0);
      const lines = data.subarray(from).toString('utf8').split('\n');
      // The lines are walked from the end, so their byte positions are worked out from the start of this chunk first.
      const offsets = [];
      let at = start + from;
      for (const line of lines) { offsets.push(at); at += Buffer.byteLength(line) + 1; }
      for (let index = lines.length - 1; index >= 0; index--) {
        const line = lines[index];
        if (!line) continue;
        if (!anchor) {
          if (!line.includes(uuid)) continue;
          const record = parse(line);
          if (record?.uuid !== uuid) continue;
          anchor = { uuid, kind: record.type === 'user' ? 'turn' : 'input', offset: offsets[index] };
          if (turnStartOf(line)) return { found: true, offset: offsets[index], turnUuid: uuid, anchor, scanned };
          continue;
        }
        const turn = turnStartOf(line);
        if (turn) return { found: true, offset: offsets[index], turnUuid: turn.uuid, anchor, scanned };
      }
      position = start;
    }
    return { found: false, reason: anchor ? 'turn-start-not-found' : 'anchor-not-found', scanned, ...(anchor ? { anchor } : {}) };
  } finally {
    await handle.close();
  }
}
