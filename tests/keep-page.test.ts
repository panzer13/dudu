import assert from 'node:assert/strict';
import test from 'node:test';
import { keepPageWhenArchived } from '../host/dudu-plugin/ui/lib/keep-page.js';

function store<T>(value: T) {
  const listeners = new Set<() => void>();
  return {
    getSnapshot: () => value,
    set(next: T) { value = next; for (const listener of listeners) listener(); },
    subscribe(listener: () => void) { listeners.add(listener); return () => { listeners.delete(listener); }; },
  };
}

/** DSH's main view as its UiWorkspaceService keeps it (`clearMain`, `replaceMain`): the conversation is let go first, the panel is switched last. */
function host() {
  const row = (id: string, mainView: number) => ({ id, retainedBy: { mainView } });
  const list = store({ byId: { a: row('a', 1), b: row('b', 0) } as Record<string, ReturnType<typeof row>> });
  const archive = store({ archivedSessionIds: [] as string[] });
  const panelInfo = store({ activePanelId: 'dudu' as string | null });
  const layout = { panelInfo, selectPanel(id: string | null) { panelInfo.set({ activePanelId: id }); } };
  const hold = (id: string, count: number) => list.set({ byId: { ...list.getSnapshot().byId, [id]: row(id, count) } });
  const dispose = keepPageWhenArchived({ layout, sessions: { list }, workspaces: { list: archive }, panelId: 'dudu' });
  return {
    layout, dispose, shown: () => panelInfo.getSnapshot().activePanelId,
    archive(id: string) { archive.set({ archivedSessionIds: [id] }); if (list.getSnapshot().byId[id].retainedBy.mainView) { hold(id, 0); layout.selectPanel(null); } },
    open(id: string, previous?: string) { hold(id, 1); if (previous) hold(previous, 0); layout.selectPanel(null); },
  };
}

test('archiving the conversation under Dudu\'s page leaves the page open, and the page can still be left', () => {
  const h = host();
  h.archive('a');
  assert.equal(h.shown(), 'dudu');
  h.layout.selectPanel(null);
  assert.equal(h.shown(), null, 'the owner leaves the page: it does not come back');
  h.layout.selectPanel('dudu');
  h.open('b');
  assert.equal(h.shown(), null, 'opening another conversation leaves the page as before');
  h.layout.selectPanel('dudu');
  h.archive('b');
  assert.equal(h.shown(), 'dudu', 'the next one that is archived as well');
  h.dispose?.();
});

test('a conversation that is only opened, or archived outside Dudu\'s page, changes nothing', () => {
  const h = host();
  h.open('b', 'a');
  assert.equal(h.shown(), null);
  h.archive('b');
  assert.equal(h.shown(), null, 'DSH\'s own page was open');
  h.layout.selectPanel('dudu');
  h.layout.selectPanel(null);
  assert.equal(h.shown(), null);
});
