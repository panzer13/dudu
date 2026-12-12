import { useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react';
import { ArrowDownFromLine, ArrowRight, ArrowUpToLine, Box, CircleDot, Copy, CopyPlus, CornerDownRight, ListTodo, LoaderCircle, Pencil, RotateCw, Signal, SquareArrowOutUpRight, Tag, Trash2, User } from 'lucide-react';
import { ContextMenu, ContextMenuContent, ContextMenuItem, ContextMenuSeparator, ContextMenuSub, ContextMenuSubContent, ContextMenuSubTrigger, ContextMenuTrigger } from '../components/context-menu.jsx';
import { Popover, PopoverAnchor, PopoverContent } from '../components/popover.jsx';
import { Dialog, DialogClose, DialogContent, DialogDescription, DialogTitle } from '../components/dialog.jsx';
import { Button } from '../components/button.jsx';
import { useServices } from '../services.jsx';
import { AgentLogo } from './AgentLogo.jsx';
import { AGENT_NAMES } from './model.js';
import { COPY_KINDS } from './copy.js';
import { useCopyIssue } from './use-copy.js';
import { T } from '../strings.js';
import { DueIcon } from './icons.jsx';
import { AgentModelChoices } from './AgentModelChoices.jsx';
import { DueChoices, DueDateDialog } from './DueMenu.jsx';
import { ProjectChoices } from './ProjectMenu.jsx';
import { StatusChoices } from './StatusMenu.jsx';
import { PriorityChoices } from './PriorityMenu.jsx';
import { LabelChoices } from './LabelMenu.jsx';
import { IssueRenameDialog } from './IssueRenameDialog.jsx';

/** Cards and list rows share the same single-issue actions and property pickers. */
export function IssueMenu({ issue, request, onChange, onAssign, onDelete, onOpenIssue, onAddSub, onDuplicate, onRestart, onPin, pinning = false, selected = false, onSelectIssue, children }) {
  const [open, setOpen] = useState(false);
  const [shortcut, setShortcut] = useState(null);
  const [customDue, setCustomDue] = useState(false);
  const [renaming, setRenaming] = useState(false);
  const [pendingSwitch, setPendingSwitch] = useState(null);
  const { conversation } = useServices();
  const card = useRef(null);
  const currentAction = useRef(null);
  const copy = useCopyIssue(request);
  const close = () => { setOpen(false); setShortcut(null); };
  const change = (patch) => { close(); onChange(issue, patch); };
  // A hovered row keeps its callback across refreshes; shortcuts must still read the latest assignment and menu state.
  useLayoutEffect(() => {
    currentAction.current = (field) => {
      if (open || customDue || renaming || pendingSwitch || (issue.agent && field === 'project')) return;
      if (field === 'delete') { onDelete(issue); return; }
      setShortcut(field);
    };
  });
  // A card that moves to another lane (an issue given an agent leaves Unassigned) is a new element: the old one must not answer for a pointer that still thinks it is on it.
  useEffect(() => () => { currentAction.current = null; }, []);
  const action = useCallback((field) => currentAction.current?.(field), []);
  const choices = (field) => {
    if (field === 'status') return <StatusChoices status={issue.status} shortcut={Boolean(shortcut)} onSelect={(status) => change({ status })} />;
    if (field === 'priority') return <PriorityChoices priority={issue.priority} onSelect={(priority) => change({ priority })} />;
    // A running issue's agent can change too: another agent takes the session's context over, another model of the same agent switches its session.
    if (field === 'agent') return <AgentModelChoices issue={issue} request={request}
      onSelect={(agent, project, selection, name) => {
        close();
        const current = conversation?.actions.issueSessionModel?.(issue.session);
        const from = current?.agent ?? issue.agent;
        if (from && from !== agent) {
          setPendingSwitch({ from, fromName: current?.name ?? AGENT_NAMES[from] ?? from, agent, name, project, selection });
        } else {
          onAssign(issue, agent, project, selection);
        }
      }} />;
    if (field === 'project') return <ProjectChoices request={request} project={issue.project} allowClear
      onSelect={(project) => change({ project })} />;
    if (field === 'labels') return <LabelChoices request={request} value={(issue.labels ?? []).map((label) => label.id)} onChange={(labels) => onChange(issue, { labels })} />;
    return <DueChoices dueAt={issue.dueAt} onSelect={(dueAt) => change({ dueAt })}
      onCustom={() => { close(); setCustomDue(true); }} />;
  };
  // Let cmdk own navigation and text in its search box; Escape and Left still close the surrounding menu.
  const pickerKeys = (event) => {
    if (event.target.closest('[cmdk-root]') && !['Escape', 'ArrowLeft', 'Tab'].includes(event.key)) event.stopPropagation();
  };
  return <>
    <Popover open={Boolean(shortcut)} onOpenChange={(value) => { if (!value) setShortcut(null); }}>
      <ContextMenu open={open} onOpenChange={(value) => { setOpen(value); if (value) setShortcut(null); }}>
        <PopoverAnchor asChild>
          <ContextMenuTrigger asChild ref={card}>
            {/* eslint-disable-next-line react-hooks/refs -- The render prop binds this callback to events; it never invokes it. */}
            {children(action)}
          </ContextMenuTrigger>
        </PopoverAnchor>
        <ContextMenuContent onCloseAutoFocus={(event) => {
          event.preventDefault();
          if (!renaming && !customDue && !pendingSwitch) card.current?.focus({ preventScroll: true });
        }}>
          {/* Select begins the menu of a row of the list, as it does in the Collector (owner, 2026-11-16): it ticks this row for bulk changes, and the boxes appear on every row. The board has none. */}
          {onSelectIssue && <>
            <ContextMenuItem onSelect={() => onSelectIssue()}><ListTodo aria-hidden="true" />{selected ? T.bulk.clear : T.collector.select}</ContextMenuItem>
            <ContextMenuSeparator />
          </>}
          {onPin && <>
            <ContextMenuItem disabled={pinning} onSelect={() => onPin(issue)}>
              {pinning ? <LoaderCircle className="animate-spin" /> : issue.pinned ? <ArrowDownFromLine strokeWidth={1.8} /> : <ArrowUpToLine strokeWidth={1.8} />}
              {issue.pinned ? T.issuePin.off : T.issuePin.on}
            </ContextMenuItem>
            <ContextMenuSeparator />
          </>}
          {[
            ['status', T.fields.status, CircleDot, 'S'],
            ['priority', T.fields.priority, Signal, 'P'],
            ['agent', T.fields.agent, User, 'A'],
            ['due', T.detail.dueDate, DueIcon, '⇧ D'],
            ['labels', T.labels.name, Tag, 'L'],
            ['project', T.detail.project, Box, '⇧ P'],
          ].map(([field, label, Icon, key]) => <ContextMenuSub key={field}>
            <ContextMenuSubTrigger disabled={Boolean(issue.agent) && field === 'project'} shortcut={key}>
              <Icon aria-hidden="true" /><span>{label}</span>
            </ContextMenuSubTrigger>
            <ContextMenuSubContent className={['due', 'agent'].includes(field) ? 'w-auto overflow-hidden p-0' : field === 'project' ? 'w-80' : field === 'labels' ? 'w-[272px]' : ['status', 'priority'].includes(field) ? 'w-[180px]' : undefined}
              onKeyDown={pickerKeys}>{choices(field)}</ContextMenuSubContent>
          </ContextMenuSub>)}
          <ContextMenuSeparator />
          <ContextMenuItem onSelect={() => { close(); setRenaming(true); }}><Pencil aria-hidden="true" />{T.views.rename}</ContextMenuItem>
          {onAddSub && !issue.parent && <ContextMenuItem onSelect={() => onAddSub(issue)}><CornerDownRight aria-hidden="true" />{T.subIssues.add}</ContextMenuItem>}
          <ContextMenuSub>
            <ContextMenuSubTrigger><Copy aria-hidden="true" /><span>{T.copy.menu}</span></ContextMenuSubTrigger>
            <ContextMenuSubContent className="w-[240px]">
              {COPY_KINDS.map((kind) => <ContextMenuItem key={kind} disabled={kind === 'id' && !issue.ref} onSelect={() => { void copy(kind, issue); }}>
                {kind === 'id' ? T.detail.copyId : T.copy[kind]}
              </ContextMenuItem>)}
            </ContextMenuSubContent>
          </ContextMenuSub>
          {onDuplicate && <ContextMenuItem onSelect={() => onDuplicate(issue)}><CopyPlus aria-hidden="true" />{T.copy.duplicate}</ContextMenuItem>}
          {onOpenIssue && <ContextMenuItem onSelect={() => onOpenIssue(issue)}><SquareArrowOutUpRight aria-hidden="true" />{T.detail.menuDetails}</ContextMenuItem>}
          {/* 重启会话 (owner, 2026-11-23, pick A): only an agent with a process of its own (not DeepSeek, which is DSH's own loop, nor 嘟嘟); grey while it works. */}
          {onRestart && issue.session && issue.agent && !['deepseek', 'dudu'].includes(issue.agent) && <ContextMenuItem disabled={issue.sessionState === 'processing'} onSelect={() => onRestart(issue)}>
            <RotateCw aria-hidden="true" />{T.detail.menuRestart}
          </ContextMenuItem>}
          <ContextMenuSeparator />
          <ContextMenuItem shortcut={/Mac/.test(navigator.platform) ? '⌘ ⌫' : 'Ctrl ⌫'} onSelect={() => onDelete(issue)}><Trash2 aria-hidden="true" />{T.settings.skills.delete}</ContextMenuItem>
        </ContextMenuContent>
      </ContextMenu>
      <PopoverContent className={['due', 'agent'].includes(shortcut) ? 'w-auto overflow-hidden p-0' : shortcut === 'project' ? 'w-80' : shortcut === 'labels' ? 'w-[272px]' : 'w-[232px]'}
        aria-label={shortcut === 'due' ? T.detail.dueDate : shortcut === 'labels' ? T.labels.name : T.fields[shortcut]}
        onCloseAutoFocus={(event) => { event.preventDefault(); if (!customDue && !renaming && !pendingSwitch) card.current?.focus({ preventScroll: true }); }}>
        {shortcut && choices(shortcut)}
      </PopoverContent>
    </Popover>
    {pendingSwitch && <Dialog open onOpenChange={(value) => { if (!value) setPendingSwitch(null); }}>
      <DialogContent className="sm:max-w-[400px]" onCloseAutoFocus={(event) => { event.preventDefault(); card.current?.focus({ preventScroll: true }); }}>
        <DialogTitle className="text-base font-semibold">{T.handoff.switchTitle}</DialogTitle>
        <div className="flex min-w-0 items-center gap-1.5 text-xs">
          <AgentLogo agent={pendingSwitch.from} className="size-3.5" />
          <span className="truncate" title={pendingSwitch.fromName}>{pendingSwitch.fromName}</span>
          <ArrowRight className="size-3 shrink-0 text-muted-foreground" aria-hidden="true" />
          <AgentLogo agent={pendingSwitch.agent} className="size-3.5" />
          <span className="truncate" title={pendingSwitch.name}>{pendingSwitch.name}</span>
        </div>
        <DialogDescription className="text-sm text-muted-foreground">{T.handoff.switchBody}</DialogDescription>
        <div className="flex justify-end gap-3">
          <DialogClose asChild><Button variant="secondary" size="sm">{T.newIssue.cancel}</Button></DialogClose>
          <Button size="sm" onClick={() => {
            setPendingSwitch(null);
            onAssign(issue, pendingSwitch.agent, pendingSwitch.project, pendingSwitch.selection);
          }}>{T.handoff.confirm}</Button>
        </div>
      </DialogContent>
    </Dialog>}
    {customDue && <DueDateDialog dueAt={issue.dueAt} onClose={() => setCustomDue(false)} onSelect={(dueAt) => change({ dueAt })}
      onCloseAutoFocus={(event) => { event.preventDefault(); card.current?.focus({ preventScroll: true }); }} />}
    {renaming && <IssueRenameDialog issue={issue} onClose={() => setRenaming(false)} onSave={(title) => onChange(issue, { title })}
      onCloseAutoFocus={(event) => { event.preventDefault(); card.current?.focus({ preventScroll: true }); }} />}
  </>;
}
