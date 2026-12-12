import { useState } from 'react';
import { Check, LoaderCircle, Search } from 'lucide-react';
import { Command, CommandEmpty, CommandInput, CommandItem, CommandList, CommandSeparator } from '../components/command.jsx';
import { cn } from '../lib/cn.js';
import { T } from '../strings.js';
import { AgentAvatar } from './icons.jsx';
import { AGENT_NAMES } from './model.js';
import { useAgentIds } from './agents.js';
import { useIssueModels } from './IssueModels.jsx';
import { ProjectChoices } from './ProjectMenu.jsx';

/**
 * T3 Code's model picker for an issue's agent: the agents down the left, the chosen agent's models in the middle, the model's reasoning
 * levels on the right (the columns of IssueModels.jsx). A model without levels, or a level, is the choice. There is no "no agent": a
 * running issue cannot go back to none, and an unassigned one is already none.
 */
export function AgentModelChoices({ issue, request, onSelect }) {
  const [project, setProject] = useState(issue.project);
  const [choosing, setChoosing] = useState(!issue.project?.path);
  const agents = useAgentIds(issue.agent, request);
  const [picked, setPicked] = useState(issue.agent ?? null);
  const agent = picked ?? agents[0] ?? null;
  const { models, selection, loading, select } = useIssueModels(request, choosing ? null : agent, project);
  if (choosing) return <ProjectChoices request={request} project={project} onSelect={(value) => { setProject(value); setChoosing(false); }} />;
  const model = models.find((item) => item.provider === selection?.provider && item.model === selection?.model);
  const efforts = model?.efforts ?? [];
  const effort = efforts.find((item) => item.id === selection?.reasoningEffort);
  return <div className="flex">
    <div className="flex w-12 shrink-0 flex-col gap-1 border-r p-1.5">
      {agents.map((id) => <button key={id} type="button" title={AGENT_NAMES[id]} aria-label={AGENT_NAMES[id]} aria-pressed={id === agent}
        className={cn('relative flex size-9 items-center justify-center rounded-md outline-none hover:bg-accent focus-visible:ring-[3px] focus-visible:ring-ring/50', id === agent && 'bg-accent')}
        onClick={() => setPicked(id)}>
        <AgentAvatar agent={id} state="idle" showActivity={false} showTitle={false} />
        {id === agent && <span className="absolute -right-[7px] top-2.5 h-4 w-0.5 rounded-full bg-primary" aria-hidden="true" />}
      </button>)}
    </div>
    <Command className="w-[304px] min-w-0 p-1.5">
      <CommandInput placeholder={T.newIssue2.searchModels} aria-label={T.newIssue2.searchModels}><Search className="size-4 shrink-0 text-muted-foreground" /></CommandInput>
      <CommandSeparator />
      <CommandList>
        {loading
          ? <div className="flex h-16 items-center justify-center"><LoaderCircle className="size-4 animate-spin text-muted-foreground" /></div>
          : <CommandEmpty>{T.searchPage.noResults}</CommandEmpty>}
        {models.map((item) => <CommandItem key={item.id} value={`${item.name} ${item.id}`}
          onSelect={() => {
            const next = { provider: item.provider, model: item.model, ...(item.defaultEffort ? { reasoningEffort: item.defaultEffort } : {}) };
            select(next);
            if (!item.efforts.length) onSelect(agent, project, next, item.name);
          }}>
          <span className="min-w-0 flex-1 truncate">{item.name}</span>
          {model?.id === item.id && <Check className="ml-auto" aria-hidden="true" />}
        </CommandItem>)}
      </CommandList>
    </Command>
    {efforts.length > 0 && <div className="w-[168px] shrink-0 border-l p-1.5">
      <div className="flex h-9 items-center px-2 text-xs text-muted-foreground">{T.pet.effort}</div>
      <div className="-mx-1.5 my-1.5 h-px bg-border" />
      {efforts.map((item) => <button key={item.id} type="button" role="menuitemradio" aria-checked={item.id === effort?.id}
        className="flex h-[34px] w-full items-center gap-2 rounded-md px-2 text-left text-sm outline-none hover:bg-accent focus-visible:ring-[3px] focus-visible:ring-ring/50"
        onClick={() => onSelect(agent, project, { ...selection, reasoningEffort: item.id }, model.name)}>
        <span className="flex-1">{item.name}</span>{item.id === effort?.id && <Check className="size-4" aria-hidden="true" />}
      </button>)}
    </div>}
  </div>;
}
