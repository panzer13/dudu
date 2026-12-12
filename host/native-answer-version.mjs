import { createHash } from 'node:crypto';

// A phone that asks for a big answer again and again (the navigation list, the board) may say which version of it it holds (`known`), and is then told that nothing changed instead of being sent
// the same bytes again. The version is a short digest of the exact answer, so anything that changes the answer changes it (docs/phone-connection.md); a phone that declared nothing is never
// sent one (native-client.mjs, `understands`).

/** A short name for exactly what an answer says: the same answer gives the same version. */
export const answerVersion = (value) => createHash('sha256').update(JSON.stringify(value)).digest('hex').slice(0, 16);

/** The answer with its version or, when the phone says it already holds that version, only that nothing changed. */
export function versionedAnswer(value, known) {
  const version = answerVersion(value);
  return known === version ? { unchanged: true, version } : { ...value, version };
}
