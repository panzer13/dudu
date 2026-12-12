import { useEffect, useState } from 'react';
import { Bot, Check, LoaderCircle, Search } from 'lucide-react';
import { Command, CommandEmpty, CommandInput, CommandItem, CommandList, CommandSeparator } from '../components/command.jsx';
import { Popover, PopoverContent, PopoverTrigger } from '../components/popover.jsx';
import { T } from '../strings.js';
import { cachedModels, loadModels, modelsKey } from './model-cache.js';

const stateOf = (key, result) => ({ key, ...result, defaultSelection: result.selection });

export function useIssueModels(request, agent, project, initial = null) {
  const key = modelsKey(agent, project);
  const [loaded, setLoaded] = useState(initial);
  // What was read before (by this form or another) is there at once; what the person chose in this one is kept apart from it.
  const kept = agent && project?.path ? cachedModels(key) : undefined;
  const current = loaded?.key === key ? loaded : kept ? stateOf(key, kept) : null;
  useEffect(() => {
    if (!agent || !project?.path) return;
    let active = true;
    let timer;
    let attempts = 0;
    const load = async () => {
      try {
        const result = await loadModels(key, async () => {
          const answer = await request('issues/models', { agent, project: { name: project.name, path: project.path } });
          if (answer?.outcome !== 'success' || !answer.models?.length) throw new Error('Models unavailable');
          return answer;
        });
        if (active) setLoaded((previous) => {
          const selection = previous?.key === key && result.models.some((item) =>
            item.provider === previous.selection?.provider && item.model === previous.selection?.model)
            ? previous.selection : result.selection;
          return { ...stateOf(key, result), selection };
        });
      } catch {
        if (active && !cachedModels(key)) timer = setTimeout(load, Math.min(30_000, 1000 * 2 ** Math.min(attempts++, 5)));
      }
    };
    void load();
    return () => { active = false; clearTimeout(timer); };
  }, [request, key, agent, project?.path, project?.name]);
  return {
    models: current?.models ?? [], selection: current?.selection,
    loading: Boolean(agent && project?.path && !current),
    ready: !agent || !project?.path || Boolean(current?.models.some((item) =>
      item.provider === current.selection?.provider && item.model === current.selection?.model)),
    select: (selection) => current && setLoaded({ ...current, selection }),
    snapshot: current,
    reset: () => current && setLoaded({ ...current, selection: current.defaultSelection }),
  };
}

/** One model pill and one linked model/effort panel, shared with the issue form's existing tokens. */
export function IssueModels({ models, selection, loading, onSelect, className }) {
  const [open, setOpen] = useState(false);
  const selected = models.find((item) => item.provider === selection?.provider && item.model === selection?.model);
  const efforts = selected?.efforts ?? [];
  const effort = efforts.find((item) => item.id === selection?.reasoningEffort);
  return <Popover open={open && !loading} onOpenChange={setOpen}>
    <PopoverTrigger asChild>
      <button type="button" className={className} disabled={loading} aria-label={T.pet.model}>
        {loading ? <LoaderCircle className="size-4 shrink-0 animate-spin text-muted-foreground" /> : <Bot className="size-4 shrink-0 text-muted-foreground" />}
        <span className="truncate">{selected?.name ?? T.pet.model}</span>
        {effort && <span className="shrink-0 text-[13px] text-muted-foreground">{effort.name}</span>}
      </button>
    </PopoverTrigger>
    <PopoverContent className={efforts.length ? 'flex w-[472px] max-w-[calc(100vw-2rem)] p-0' : 'w-[304px] p-0'} align="start">
      <Command className="min-w-0 flex-1 p-1.5">
        <CommandInput placeholder={T.newIssue2.searchModels} aria-label={T.newIssue2.searchModels}><Search className="size-4 shrink-0 text-muted-foreground" /></CommandInput>
        <CommandSeparator />
        <CommandList>
          <CommandEmpty>{T.searchPage.noResults}</CommandEmpty>
          {models.map((item) => <CommandItem key={item.id} value={`${item.name} ${item.id}`}
            onSelect={() => {
              if (selected?.id !== item.id) onSelect({ provider: item.provider, model: item.model, ...(item.defaultEffort ? { reasoningEffort: item.defaultEffort } : {}) });
              if (!item.efforts.length) setOpen(false);
            }}>
            <span className="min-w-0 flex-1 truncate">{item.name}</span>
            {selected?.id === item.id && <Check className="ml-auto" aria-hidden="true" />}
          </CommandItem>)}
        </CommandList>
      </Command>
      {efforts.length > 0 && <div className="w-[168px] shrink-0 border-l p-1.5">
        <div className="flex h-9 items-center px-2 text-xs text-muted-foreground">{T.pet.effort}</div>
        <div className="-mx-1.5 my-1.5 h-px bg-border" />
        {efforts.map((item) => <button key={item.id} type="button" role="menuitemradio" aria-checked={item.id === effort?.id}
          className="flex h-[34px] w-full items-center gap-2 rounded-md px-2 text-left text-sm outline-none hover:bg-accent focus-visible:ring-[3px] focus-visible:ring-ring/50"
          onClick={() => { onSelect({ ...selection, reasoningEffort: item.id }); setOpen(false); }}>
          <span className="flex-1">{item.name}</span>{item.id === effort?.id && <Check className="size-4" aria-hidden="true" />}
        </button>)}
      </div>}
    </PopoverContent>
  </Popover>;
}
