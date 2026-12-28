/** What a list of sub-agents says of one. */
const KEYS = new Set(['title', 'modelSelection', 'userQuestions', 'subagent', 'subagentTiming', 'sessionListMetadata']);

/**
 * The projections of a sub-agent's session that is not loaded, without opening its log: DSH writes them down at the end of every turn and holds them in memory. Opening the logs instead
 * read 142 MB for the 61 ended sub-agents of one conversation, again at every poll of the phone (2026-12-23).
 *
 * Answers `undefined` for a loaded session: the ordinary read is from memory then, and exact. A DSH before 0.3.0 may hand nothing out: the values are empty then and the list
 * goes without the time a sub-agent took (owner, 2026-12-23: 「不用管旧的了，就按 0.3.0 支持就行」).
 */
export function createRestingProjections({ isLoaded, persistence, projections }) {
  return async function restingProjections(id) {
    if (isLoaded(id)) return undefined;
    let values;
    try { values = projections()?.getProjectionsFromCache?.((await persistence().stat(id)).header, KEYS)?.values; } catch { /* nothing written down */ }
    // It may have started while its file was looked at.
    return isLoaded(id) ? undefined : values ?? {};
  };
}
