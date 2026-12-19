import { useRef, useState, useSyncExternalStore } from 'react';
import { ToggleGroup } from 'radix-ui';
import { Button } from '../components/button.jsx';
import { Scope } from './scope.jsx';
import { T } from '../strings.js';

import fastIcon from '../assets/speed-priority.svg';
import ultraIcon from '../assets/speed-ultrafast.svg';

// The SVG data URLs emitted by esbuild can contain literal attribute quotes.
function maskUrl(asset) {
  return `url("${asset.replaceAll('"', '%22')}")`;
}
const icons = { priority: maskUrl(fastIcon), ultrafast: maskUrl(ultraIcon) };
const iconStyle = 'height:12px;background:#676974;mask:var(--dudu-speed-icon) center/contain no-repeat';
const styles = Object.entries(icons).map(([tier, image]) => {
  const card = '[data-composer-card]:has([data-dudu-speed="'+tier+'"])';
  const label = card + ' button[aria-haspopup="menu"] > span:has([data-provider-id="codex"])';
  // DSH renders the effort immediately after the model label, when present.
  return label+' + span::after,'+label+':not(:has(+span))::after{content:"";display:inline-block;vertical-align:-1px;margin-inline-start:3px;--dudu-speed-icon:'+image+';width:'+(tier === 'priority' ? 12 : 15)+'px;'+iconStyle+'}';
}).join('\n') + '.dudu .dudu-speed-icon{display:inline-block;flex:none;' + iconStyle + '}';

function Options({ directory, sessionId, request, locked, reportFailure, useProjection, useSession, catalog }) {
  const snapshot = useSyncExternalStore(listener => directory.subscribe(listener), () => directory.getSnapshot());
  const model = snapshot.current?.provider === 'codex' ? snapshot.current.model : null;
  const selection = useProjection('duduCodexSpeed');
  const isSubagent = useSession(state => !!state.subagent);
  // Keep one catalog for the open menu so a background refresh cannot shift its rows under the pointer.
  const [models] = useState(catalog);
  const offered = model && models[model];
  const [saving, setSaving] = useState(false);
  const pending = useRef(false);
  const tiers = Array.isArray(offered) ? Object.keys(icons).filter(tier => offered.includes(tier)) : [];
  if (!tiers.length || isSubagent || String(sessionId).startsWith('dudu-assistant-')) return null;
  tiers.unshift('standard');
  const active = selection?.model === model && tiers.includes(selection.tier) ? selection.tier : 'standard';
  async function pick(tier) {
    if (!tier || locked || pending.current || active === tier) return;
    pending.current = true;
    setSaving(true);
    try {
      const result = await request('sessions/codex-speed', { session: 'dsh:' + sessionId, model, tier });
      if (result.outcome !== 'success') reportFailure(T.pet.failed);
    } catch { reportFailure(T.pet.failed); }
    finally { pending.current = false; setSaving(false); }
  }
  return <Scope floating><ToggleGroup.Root type="single" value={active} onValueChange={pick}
    aria-label={tiers.map(tier => T.codexSpeed[tier]).join(' / ')} disabled={locked || saving} className="mx-2 my-1 flex rounded-lg bg-muted p-0.5"
    onKeyDown={e => { if (['ArrowLeft','ArrowRight','ArrowUp','ArrowDown','Home','End','Enter',' '].includes(e.key)) e.stopPropagation(); }}>
    {tiers.map(tier => <ToggleGroup.Item key={tier} value={tier} asChild>
      <Button variant="ghost" size="xs" className="h-6 grow gap-1 rounded-none px-2 font-normal first:rounded-l-md last:rounded-r-md data-[state=on]:bg-input">
        {icons[tier] && <span aria-hidden="true" className="dudu-speed-icon" style={{ '--dudu-speed-icon': icons[tier], width: tier === 'priority' ? 12 : 15 }} />}
        {T.codexSpeed[tier]}
      </Button>
    </ToggleGroup.Item>)}
  </ToggleGroup.Root></Scope>;
}

export function installCodexSpeed(ctx, request) {
  const name = 'conversation.input.model.options';
  return ctx.slots.inject(name, () => {
    const style = document.createElement('style');
    style.textContent = styles;
    document.head.appendChild(style);
    const modelStore = ctx.modelDirectories.catalog?.store;
    let snapshot;
    let catalog = {};
    let pending;
    const sync = () => {
      const value = modelStore?.getSnapshot().value;
      if (value === snapshot) return;
      snapshot = value;
      pending?.abort();
      if (!value?.groups.some(group => group.id === 'codex')) { catalog = {}; return; }
      const controller = new AbortController();
      pending = controller;
      request('sessions/codex-tiers', {}, { signal: controller.signal })
        .then(result => { if (!controller.signal.aborted) catalog = result.models ?? {}; })
        .catch(() => { /* Keep the previous catalog on a transient error. */ });
    };
    const unsubscribe = modelStore?.subscribe(sync);
    sync();
    const inject = sessionId => ({ directory: ctx.modelDirectories.directoryFor(sessionId).store });
    const options = ctx.slots.register({ name, id: 'dudu-speed', order: -100, inject },
      props => <Options {...props} request={request} catalog={catalog} />);
    const indicator = ctx.slots.inject('conversation.input.right', () => ctx.slots.register({
      name: 'conversation.input.right', id: 'dudu-speed-state', inject,
    }, function Indicator({ useProjection, directory }) {
      const selection = useProjection('duduCodexSpeed');
      const { current } = useSyncExternalStore(listener => directory.subscribe(listener), () => directory.getSnapshot());
      return current?.provider === 'codex' && selection?.model === current.model && icons[selection.tier]
        ? <span hidden data-dudu-speed={selection.tier}/> : null;
    }));
    return () => { unsubscribe?.(); pending?.abort(); indicator(); options(); style.remove(); };
  });
}
