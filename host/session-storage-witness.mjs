import { createHash } from 'node:crypto';
import { stat } from 'node:fs/promises';

/**
 * Persistence revisions are comparable only within one DSH service instance.
 * Durable caches therefore also need an independently checkable physical identity.
 * Only DSH's public, current JSONL location supports this; other backends keep
 * using their ordinary reads. No event contents or private storage layout is read.
 *
 * The device number is not part of it: macOS gives a volume another one after a restart of
 * the Mac, which made every saved witness wrong and every conversation be read again
 * (2026-12-28: 829 MB for the titles alone, 57 s after a boot). The path, the inode and the
 * nanosecond times already tell a replaced or restored journal apart.
 */
export function storageWitnessOf(snapshot, file) {
  return createHash('sha256').update(JSON.stringify([
    snapshot.location.path, snapshot.header?.version,
    ...[file.ino, file.size, file.mtimeNs, file.ctimeNs, file.birthtimeNs].map(String),
  ])).digest('hex');
}

export async function sessionStorageWitness(snapshot, signal) {
  if (snapshot?.formatStatus === 'migration-required' || snapshot?.location?.kind !== 'jsonl'
    || typeof snapshot.location.path !== 'string') return null;
  signal?.throwIfAborted();
  let file;
  try { file = await stat(snapshot.location.path, { bigint: true }); }
  catch { signal?.throwIfAborted(); return null; }
  signal?.throwIfAborted();
  if (!file.isFile()) return null;
  return storageWitnessOf(snapshot, file);
}

/** Capture while the caller owns the journal writer, after its flush. */
export async function sessionStorageCheckpoint(persistence, id) {
  const before = await persistence.stat(id);
  const witness = await sessionStorageWitness(before);
  if (!witness) return null;
  const after = await persistence.stat(id);
  if (before.revision !== after?.revision || JSON.stringify(before.header) !== JSON.stringify(after.header)
    || witness !== await sessionStorageWitness(after)) return null;
  return { witness, header: JSON.stringify(before.header) };
}
