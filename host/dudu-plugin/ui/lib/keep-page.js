/**
 * Keep Dudu's page open when the conversation under it is archived.
 * DSH's main view still holds the conversation it showed last while Dudu's page covers it. When that one is archived (deleting an issue does it), DSH empties its main view and
 * calls `layout.selectPanel(null)`, which took the owner from Dudu's page to DSH's start page (2026-12-28: 「正常应该是停留在当前页面才对」; the same code in DSH 0.2.2 to 0.4).
 * Every other way out of the page has a conversation in the main view by then, or was not caused by an archived one, and is left alone.
 */
export function keepPageWhenArchived({ layout, sessions, workspaces, panelId }) {
  if (!layout.panelInfo?.subscribe || !sessions.list?.subscribe || !workspaces?.list?.getSnapshot) return undefined;
  const inMainView = (row) => row?.retainedBy?.mainView > 0;
  let main;
  let active = layout.panelInfo.getSnapshot().activePanelId;
  /** Remembers the conversation in DSH's main view; false when there is none now. */
  const occupied = () => {
    const { byId } = sessions.list.getSnapshot();
    if (inMainView(byId[main])) return true;
    const row = Object.values(byId).find(inMainView);
    if (row) main = row.id;
    return Boolean(row);
  };
  occupied();
  const offSessions = sessions.list.subscribe(occupied);
  const offPanel = layout.panelInfo.subscribe(() => {
    const next = layout.panelInfo.getSnapshot().activePanelId;
    if (next === active) return;
    const left = active;
    active = next;
    if (occupied()) return;
    const archived = main !== undefined && workspaces.list.getSnapshot().archivedSessionIds?.includes(main);
    // Once only: the next time the page is left with an empty main view, it is the owner who leaves it.
    main = undefined;
    if (left === panelId && next === null && archived) layout.selectPanel(panelId);
  });
  return () => { offSessions(); offPanel(); };
}
