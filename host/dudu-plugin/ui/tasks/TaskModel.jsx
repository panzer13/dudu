import { useState } from 'react';
import { Check, ChevronDown, Search } from 'lucide-react';
import { Command, CommandEmpty, CommandInput, CommandItem, CommandList, CommandSeparator } from '../components/command.jsx';
import { Popover, PopoverContent, PopoverTrigger } from '../components/popover.jsx';
import { ModelRows } from '../issues/ModelChoiceList.jsx';
import { T } from '../strings.js';
import { chooseModel, modelChoice } from './format.js';

/**
 * The 模型 row of the task form: the model with its thinking level in grey behind it, and the linked model and level panel of the issue forms (IssueModels.jsx) under it (owner, 2026-12-23: `.local/designs/task-effort-2026-12-23/`).
 * 默认模型 has no level: it runs as that model is set. `saved` is the task as it is stored: its names are shown until the plugin has sent the models, or when the model is not among them any more.
 */
export function TaskModel({ value, onChange, models = [], saved, disabled, blank }) {
  const [open, setOpen] = useState(false);
  const selected = modelChoice(value, models);
  const efforts = selected?.efforts ?? [];
  const known = saved?.model === value.model ? saved : null;
  const name = value.model ? selected?.name ?? known?.modelName ?? value.model : T.tasks.defaultModel;
  const level = value.reasoningEffort && (efforts.find((item) => item.id === value.reasoningEffort)?.name ?? (known?.reasoningEffort === value.reasoningEffort ? known.effortName : null) ?? value.reasoningEffort);
  const pick = (choice, stay) => { onChange(chooseModel(value, choice)); if (!stay) setOpen(false); };
  return <Popover open={open} onOpenChange={setOpen}>
    <PopoverTrigger asChild>
      <button type="button" aria-label={T.tasks.model} disabled={disabled} className="dudu-task-rule-select outline-none focus-visible:ring-2 focus-visible:ring-ring">
        <span className="dudu-task-rule-label">{T.tasks.model}</span>
        <span className="dudu-task-select-face"><span className="min-w-0 truncate">{blank ? '—' : name}</span>
          {!blank && level && <span className="shrink-0 text-[13px] text-muted-foreground">{level}</span>}<ChevronDown className="size-3.5 shrink-0" aria-hidden="true" /></span>
      </button>
    </PopoverTrigger>
    <PopoverContent align="end" sideOffset={4} collisionPadding={12} className={efforts.length ? 'flex w-[472px] max-w-[calc(100vw-2rem)] p-0' : 'w-[304px] p-0'}>
      <Command className="min-w-0 flex-1 p-1.5" defaultValue={selected ? `${selected.name} ${selected.group ?? ''} ${selected.id}` : T.tasks.defaultModel}>
        <CommandInput placeholder={T.newIssue2.searchModels} aria-label={T.newIssue2.searchModels}><Search className="size-4 shrink-0 text-muted-foreground" /></CommandInput>
        <CommandSeparator />
        <CommandList>
          <CommandEmpty>{T.searchPage.noResults}</CommandEmpty>
          <CommandItem value={T.tasks.defaultModel} onSelect={() => pick(null)}><span>{T.tasks.defaultModel}</span>{!value.model && <Check className="ml-auto" aria-hidden="true" />}</CommandItem>
          <ModelRows models={models} selectedId={selected?.id} onSelect={(item) => pick(item, item.efforts.length > 0)} />
        </CommandList>
      </Command>
      {efforts.length > 0 && <div className="w-[168px] shrink-0 border-l p-1.5">
        <div className="flex h-9 items-center px-2 text-xs text-muted-foreground">{T.pet.effort}</div>
        <div className="-mx-1.5 my-1.5 h-px bg-border" />
        {efforts.map((item) => <button key={item.id} type="button" role="menuitemradio" aria-checked={item.id === value.reasoningEffort}
          className="flex h-[34px] w-full items-center gap-2 rounded-md px-2 text-left text-sm outline-none hover:bg-accent focus-visible:ring-[3px] focus-visible:ring-ring/50"
          onClick={() => { onChange({ ...value, modelProvider: selected.provider, reasoningEffort: item.id }); setOpen(false); }}>
          <span className="flex-1">{item.name}</span>{item.id === value.reasoningEffort && <Check className="size-4" aria-hidden="true" />}
        </button>)}
      </div>}
    </PopoverContent>
  </Popover>;
}
