/**
 * Which read of the inbox list is on the screen for the query being asked: `key` is the tab, the filter and how many pages are wanted, `scope` is the tab and the filter alone.
 * Its own, once it is there. Until then a read of the same tab and filter that holds rows stays, so that asking for the next page does not empty the list under the owner's
 * scroll (the white screen at the bottom of the handled tab, and the list jumping back to its top, owner, 2026-12-09). What was read for another tab or filter is not shown for this one:
 * it says loading.
 */
export function shownRead(state, key, scope) {
  if (state.key === key) return state;
  if (state.scope === scope && state.value) return state;
  return { key, scope, status: 'loading', value: null };
}
