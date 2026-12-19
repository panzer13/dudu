import { useEffect, useRef, useState } from 'react';
import { createWithAttachments } from '../../../assistant/issues/create-with-attachments.mjs';
import { Box, CornerDownRight, LoaderCircle, MoreHorizontal, Tag, User, X } from 'lucide-react';
import { Button } from '../components/button.jsx';
import { Dialog, DialogContent, DialogDescription, DialogTitle } from '../components/dialog.jsx';
import { Popover, PopoverContent, PopoverTrigger } from '../components/popover.jsx';
import { useToast } from '../components/toast.jsx';
import { cn } from '../lib/cn.js';
import { T } from '../strings.js';
import { AgentMenu } from './AgentMenu.jsx';
import { AttachmentDrafts, fileDrafts, uploadDraft } from './Attachments.jsx';
import { DueChoices, DueDateDialog, DueMenu } from './DueMenu.jsx';
import { dueInfo } from './due.js';
import { AgentAvatar, DueIcon, PriorityIcon, StatusIcon } from './icons.jsx';
import { LabelChoices } from './LabelMenu.jsx';
import { AGENT_NAMES } from './model.js';
import { PriorityChoices } from './PriorityMenu.jsx';
import { IssueModels, useIssueModels } from './IssueModels.jsx';
import { ProjectMenu } from './ProjectMenu.jsx';
import { RichText } from './RichText.jsx';
import { StatusMenu } from './StatusMenu.jsx';
import { ParentDialog } from './SubIssues.jsx';
import { initialIssueStatus, statusLabel } from './workflow.js';

// Keep unfinished forms in this host page, including File objects and their preview URLs.
const creationDrafts = new WeakMap();

// One chip of the row of quick values, as Linear's: round, outlined, the value's own icon and its name; the menu of the value opens on it.
const chip = 'inline-flex h-8 max-w-[220px] items-center gap-1.5 rounded-full border bg-transparent px-3 text-sm outline-none hover:bg-accent focus-visible:ring-[3px] focus-visible:ring-ring/50 data-[state=open]:bg-accent';

/**
 * "New issue", as Linear's: a title and a description, then a row of chips for the values that are chosen on the spot (status, priority, project, agent (once there is a project), labels, and
 * under "…" the due date and the parent issue), and Create issue. The issue starts in the default status with no
 * project and no agent, or with the value of the group it was added from (`preset`); `parent` ({ id, ref, title, status }) makes it a sub-issue. `initial` is the title and
 * the description it opens with (the Collector's "new issue" from a record); it is read when the dialog is mounted.
 */
export function NewIssueDialog({ open, onOpenChange, onCreate, request, preset = {}, initial = {}, parent: givenParent = null }) {
  const [draftStore] = useState(() => {
    const host = request ?? onCreate;
    if (!creationDrafts.has(host)) creationDrafts.set(host, new Map());
    return creationDrafts.get(host);
  });
  const [draftKey] = useState(() => JSON.stringify([preset, initial, givenParent?.id ?? null]));
  const [saved] = useState(() => draftStore.get(draftKey));
  const [title, setTitle] = useState(saved?.title ?? initial.title ?? '');
  const [brief, setBrief] = useState(saved?.brief ?? initial.brief ?? '');
  const [busy, setBusy] = useState(false);
  const [confirmingDiscard, setConfirmingDiscard] = useState(false);
  const [problem, setProblem] = useState('');
  const [status, setStatus] = useState(saved?.status);
  const [priority, setPriority] = useState(saved?.priority);
  const [project, setProject] = useState(saved?.project);
  const [agent, setAgent] = useState(saved?.agent);
  const [labels, setLabels] = useState(saved?.labels ?? preset.labels ?? []);
  const [dueAt, setDueAt] = useState(saved?.dueAt ?? preset.dueAt ?? null);
  const [parent, setParent] = useState(saved?.parent);
  const [more, setMore] = useState(null); // null: closed, 'menu' | 'due': the "…" menu and what it shows
  const [customDue, setCustomDue] = useState(false);
  const [choosingParent, setChoosingParent] = useState(false);
  const titleBox = useRef(null);
  // What was pasted (owner, 2026-11-06: "新建的时候需要能够粘贴图片"): kept as drafts, as in the comment box, and saved with the issue once it is made.
  const [drafts, setDrafts] = useState(saved?.drafts ?? []);
  const draftRef = useRef(saved?.drafts ?? []);
  const toast = useToast();
  const replaceDrafts = (items) => { draftRef.current = items; setDrafts(items); };
  const attach = (picked) => {
    if (busy) return;
    if (draftRef.current.length + picked.length > 100) { setProblem(T.toast.failed); return; }
    replaceDrafts([...draftRef.current, ...fileDrafts(picked)]);
  };
  const removeDraft = (id) => {
    const item = draftRef.current.find((draft) => draft.id === id);
    if (item?.url) URL.revokeObjectURL(item.url);
    replaceDrafts(draftRef.current.filter((draft) => draft.id !== id));
  };
  const chosenStatus = status ?? preset.status ?? initialIssueStatus();
  const chosenPriority = priority ?? preset.priority ?? 'none';
  const chosenProject = project === undefined ? preset.project : project;
  const chosenAgent = agent === undefined ? preset.agent : agent;
  const chosenParent = parent === undefined ? givenParent : parent;
  const modelChoice = useIssueModels(request, chosenAgent, chosenProject, saved?.models);
  useEffect(() => {
    if (open) draftStore.set(draftKey, {
      title, brief, status: chosenStatus, priority: chosenPriority, project: chosenProject ?? null,
      agent: chosenAgent ?? null, labels, dueAt, parent: chosenParent ?? null, drafts, models: modelChoice.snapshot,
    });
  }, [open, draftStore, draftKey, title, brief, chosenStatus, chosenPriority, chosenProject, chosenAgent, labels, dueAt, chosenParent, drafts, modelChoice.snapshot]);
  const hasDraft = Boolean(title.trim() || brief.trim() || drafts.length || chosenProject || chosenAgent || chosenParent
    || labels.length || dueAt != null || chosenPriority !== 'none' || chosenStatus !== initialIssueStatus());
  const reset = (discard = false) => {
    if (discard) draftStore.set(draftKey, {
      title: '', brief: '', status: initialIssueStatus(), priority: 'none', project: null, agent: null,
      labels: [], dueAt: null, parent: null, drafts: [], models: null,
    });
    else draftStore.delete(draftKey);
    modelChoice.reset();
    for (const item of draftRef.current) if (item.url) URL.revokeObjectURL(item.url);
    replaceDrafts([]);
    setTitle(''); setBrief(''); setProblem(''); setBusy(false);
    setStatus(discard ? initialIssueStatus() : undefined); setPriority(discard ? 'none' : undefined);
    setProject(discard ? null : undefined); setAgent(discard ? null : undefined);
    setLabels([]); setDueAt(null); setParent(discard ? null : undefined); setMore(null);
    setConfirmingDiscard(false);
  };
  const discard = () => { reset(true); onOpenChange(false); };
  const cancel = () => { if (hasDraft) setConfirmingDiscard(true); else discard(); };
  const create = async () => {
    if (!title.trim() || busy || !modelChoice.ready) return;
    setBusy(true);
    setProblem('');
    try {
      const rest = { ...preset };
      delete rest.parent; // the window's own parent (which may have been taken off), labels and due date are sent below
      delete rest.labels;
      delete rest.dueAt;
      delete rest.priority;
      const fields = {
        ...rest, status: chosenStatus, ...(chosenPriority === 'none' ? {} : { priority: chosenPriority }), project: chosenProject ?? null, agent: chosenProject?.path ? chosenAgent ?? null : null,
        ...(labels.length ? { labels } : {}), ...(dueAt != null ? { dueAt } : {}), ...(chosenParent ? { parent: chosenParent.id } : {}),
        title: title.trim(), ...(brief.trim() ? { brief: brief.trim() } : {}),
      };
      const pending = [...draftRef.current];
      const result = await createWithAttachments({
        fields, selection: chosenProject?.path && chosenAgent ? modelChoice.selection : undefined,
        add: onCreate,
        prepare: pending.length ? async (issue) => {
          if (!request) throw new Error('Attachments are unavailable.');
          const attachmentIds = [];
          for (const draft of pending) attachmentIds.push(await uploadDraft(issue.id, draft));
          return request('issues/message', { id: issue.id, text: '', attachmentIds, initial: true, requestId: crypto.randomUUID() });
        } : undefined,
        assign: (id, agent, selection) => request('issues/assign', { id, agent, ...(selection ? { selection } : {}) }),
      });
      if (result?.outcome !== 'success') throw new Error(result?.message || T.newIssue.failed);
      if (result.attachmentsFailed) toast?.({ message: T.toast.failed });
      reset();
      onOpenChange(false);
    } catch {
      setProblem(T.newIssue.failed);
      setBusy(false);
    }
  };
  const [now] = useState(() => Date.now());
  const due = dueAt == null ? null : dueInfo(dueAt, now);
  return (
    <><Dialog open={open} onOpenChange={(next) => { if (!busy) onOpenChange(next); }}>
      <DialogContent className="max-h-[calc(100dvh-2rem)] gap-3 overflow-y-auto sm:max-w-[640px]"
        onPasteCapture={(event) => { if (event.clipboardData?.files.length) { event.preventDefault(); event.stopPropagation(); attach(event.clipboardData.files); } }}>
        <DialogTitle className="sr-only">{T.newIssue.title}</DialogTitle>
        <DialogDescription className="sr-only">{T.newIssue.description}</DialogDescription>
        {chosenParent && <div className="flex w-fit max-w-full items-center rounded-lg border text-sm" data-new-issue-parent={chosenParent.id}>
          <span className="flex min-w-0 items-center gap-2 px-2.5 py-1.5">
            <CornerDownRight className="size-4 shrink-0 text-muted-foreground" aria-hidden="true" />
            {chosenParent.ref && <span className="shrink-0 text-muted-foreground tabular-nums">{chosenParent.ref}</span>}
            <span className="truncate">{chosenParent.title}</span>
          </span>
          <button type="button" aria-label={T.subIssues.removeParent} onClick={() => setParent(null)} className="flex h-full items-center self-stretch rounded-r-lg border-l px-2 outline-none hover:bg-accent focus-visible:ring-[3px] focus-visible:ring-ring/50"><X className="size-4" aria-hidden="true" /></button>
        </div>}
        <input
          ref={titleBox} value={title} onChange={(event) => setTitle(event.target.value)} placeholder={T.newIssue.titlePlaceholder} aria-label={T.newIssue.titlePlaceholder} autoFocus
          onKeyDown={(event) => { if (event.key === 'Enter' && !event.nativeEvent.isComposing) { event.preventDefault(); create(); } }}
          className="h-9 w-full rounded-md bg-transparent text-lg font-semibold outline-none placeholder:text-muted-foreground"
        />
        {/* A long description (a Collector record's whole text) scrolls inside its own box: the window stays within the screen, with the title, the values and Create issue in view. */}
        <RichText className="max-h-[min(50dvh,420px)] min-h-12 overflow-y-auto [&_.dudu-rich]:min-h-12" value={brief} onChange={setBrief} onSubmit={create} label={T.newIssue.briefPlaceholder} placeholder={T.newIssue.briefPlaceholder} />
        {drafts.length > 0 && <AttachmentDrafts drafts={drafts} disabled={busy} onRemove={removeDraft} />}
        {problem && <p className="text-xs text-danger-foreground" role="alert">{problem}</p>}
        <div className="flex flex-wrap items-center gap-1.5" data-new-issue-values="">
          <StatusMenu status={chosenStatus} onSelect={setStatus}>
            <button type="button" className={chip} aria-label={statusLabel(chosenStatus)}><StatusIcon status={chosenStatus} /><span className="truncate">{statusLabel(chosenStatus)}</span></button>
          </StatusMenu>
          {request && <>
            <ProjectMenu request={request} project={chosenProject} onSelect={(value) => { setProject(value); if (value?.path !== chosenProject?.path) setAgent(null); }}>
              <button type="button" className={chip} aria-label={chosenProject?.name ?? T.projects.choose}><Box className="size-4 text-muted-foreground" aria-hidden="true" /><span className="truncate">{chosenProject?.name ?? T.fields.project}</span></button>
            </ProjectMenu>
            {/* The agent comes after the project and only once there is one (owner, 2026-11-06: "没必要一个框选两个"): its list is agents only, with no project to choose in it. */}
            {chosenProject?.path && (
              <AgentMenu project={chosenProject} agent={chosenAgent} onSelect={(value) => setAgent(value)}>
                <button type="button" className={chip} aria-label={AGENT_NAMES[chosenAgent] ?? T.noAgent}>
                  {chosenAgent ? <AgentAvatar agent={chosenAgent} state="idle" compact showTitle={false} /> : <User className="size-4 text-muted-foreground" aria-hidden="true" />}
                  <span className="truncate">{AGENT_NAMES[chosenAgent] ?? T.fields.agent}</span>
                </button>
              </AgentMenu>
            )}
            {chosenProject?.path && chosenAgent && <IssueModels {...modelChoice} onSelect={modelChoice.select} className={chip} />}
          </>}
          {due && <DueMenu dueAt={dueAt} onChange={setDueAt}>
            <button type="button" className={chip} aria-label={T.detail.dueDate}><DueIcon /><span className="truncate">{due.text}</span></button>
          </DueMenu>}
          {request && <Popover open={more !== null} onOpenChange={(next) => setMore(next ? 'menu' : null)}>
            <PopoverTrigger asChild><button type="button" className={cn(chip, 'px-2')} aria-label={T.newIssue2.more}><MoreHorizontal className="size-4" aria-hidden="true" /></button></PopoverTrigger>
            <PopoverContent className="w-[232px]" align="start" aria-label={T.newIssue2.more}>
              {more === 'due'
                ? <DueChoices dueAt={dueAt} onSelect={(value) => { setMore(null); setDueAt(value); }} onCustom={() => { setMore(null); setCustomDue(true); }} />
                : more === 'priority' ? <PriorityChoices priority={chosenPriority} onSelect={(value) => { setPriority(value); setMore(null); }} />
                : more === 'labels' ? <LabelChoices request={request} value={labels} onChange={setLabels} />
                : <div className="flex flex-col gap-0.5">
                  <button type="button" onClick={() => setMore('priority')} className="flex h-8 items-center gap-2 rounded-md px-2 text-left text-sm outline-none hover:bg-accent focus-visible:ring-[3px] focus-visible:ring-ring/50"><PriorityIcon priority={chosenPriority} />{T.fields.priority}</button>
                  <button type="button" onClick={() => setMore('labels')} className="flex h-8 items-center gap-2 rounded-md px-2 text-left text-sm outline-none hover:bg-accent focus-visible:ring-[3px] focus-visible:ring-ring/50"><Tag className="size-4" aria-hidden="true" />{T.labels.name}</button>
                  <button type="button" onClick={() => setMore('due')} className="flex h-8 items-center gap-2 rounded-md px-2 text-left text-sm outline-none hover:bg-accent focus-visible:ring-[3px] focus-visible:ring-ring/50"><DueIcon />{T.detail.dueDate}</button>
                  <button type="button" onClick={() => { setMore(null); setChoosingParent(true); }} className="flex h-8 items-center gap-2 rounded-md px-2 text-left text-sm outline-none hover:bg-accent focus-visible:ring-[3px] focus-visible:ring-ring/50"><CornerDownRight className="size-4" aria-hidden="true" />{T.subIssues.setParent}</button>
                </div>}
            </PopoverContent>
          </Popover>}
        </div>
          <div className="flex items-center justify-end gap-3">
            <Button variant="ghost" size="sm" disabled={busy} onClick={cancel}>{T.newIssue.cancel}</Button>
            <Button size="sm" disabled={!title.trim() || busy || !modelChoice.ready} aria-busy={busy || undefined} onClick={create}>{busy && <LoaderCircle className="animate-spin" />}{T.newIssue.create}</Button>
          </div>
        {customDue && <DueDateDialog dueAt={dueAt} onClose={() => setCustomDue(false)} onSelect={setDueAt} />}
        <ParentDialog request={request} open={choosingParent} onOpenChange={setChoosingParent} onSelect={(issue) => setParent({ id: issue.id, ref: issue.ref, title: issue.title, status: issue.status })} />
      </DialogContent>
    </Dialog>
    <Dialog open={open && confirmingDiscard} onOpenChange={setConfirmingDiscard}>
      <DialogContent className="sm:max-w-[400px]">
        <DialogTitle className="text-base font-semibold">{T.newIssue.discardTitle}</DialogTitle>
        <DialogDescription className="text-sm text-muted-foreground">{T.newIssue.discardBody}</DialogDescription>
        <div className="flex justify-end gap-3">
          <Button variant="secondary" size="sm" onClick={() => setConfirmingDiscard(false)}>{T.newIssue.keep}</Button>
          <Button variant="destructive" size="sm" onClick={discard}>{T.newIssue.discard}</Button>
        </div>
      </DialogContent>
    </Dialog></>
  );
}
