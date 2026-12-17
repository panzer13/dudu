import { useRef, useState } from 'react';
import { LoaderCircle } from 'lucide-react';
import { Button } from '../components/button.jsx';
import { Dialog, DialogClose, DialogContent, DialogTitle } from '../components/dialog.jsx';
import { Textarea } from '../components/textarea.jsx';
import { AgentLogo } from '../issues/AgentLogo.jsx';
import { ConversationAvatar } from '../issues/ConversationAvatar.jsx';
import { ConversationTitle } from '../issues/conversation-row.jsx';
import { T } from '../strings.js';
import { issueRef } from './ConversationPicker.jsx';

/** The confirmation shared by the row menu, selection bar and record detail. */
export function ForwardDialog({ records, issue, onForward, onSent, onClose, returnFocus }) {
  const dialog = useRef(null);
  const [note, setNote] = useState('');
  const [sending, setSending] = useState(false);
  const [failed, setFailed] = useState(false);
  const record = records[0];
  const preview = records.length === 1
    ? [record.ref, record.from, record.connectorName].filter(Boolean).join(' · ')
    : T.bulk.selected(records.length);

  const send = async () => {
    if (sending) return;
    setSending(true);
    setFailed(false);
    const sent = await onForward(records, issue, note.trim());
    if (sent) {
      onClose();
      onSent?.();
    } else {
      setSending(false);
      setFailed(true);
    }
  };

  return (
    <Dialog open onOpenChange={(open) => { if (!open && !sending) onClose(); }}>
      <DialogContent ref={dialog} className="max-h-[calc(100dvh-2rem)] gap-0 overflow-hidden p-6 sm:max-w-[472px]"
        aria-describedby={undefined} aria-busy={sending || undefined}
        onOpenAutoFocus={(event) => { event.preventDefault(); dialog.current?.focus({ preventScroll: true }); }}
        onCloseAutoFocus={(event) => { event.preventDefault(); returnFocus?.focus({ preventScroll: true }); }}>
        <div className="-m-1 min-h-0 overflow-y-auto p-1">
          <DialogTitle className="text-[15px]/[23px] font-semibold">{T.collector.forwardTo}</DialogTitle>
          <div className="mt-2 flex items-center gap-2.5 text-sm">
            <ConversationAvatar title={issue.title} size={28} />
            <span className="shrink-0 text-muted-foreground tabular-nums">{issueRef(issue)}</span>
            <ConversationTitle issue={issue} className="flex-1 font-medium" />
            <AgentLogo agent={issue.agent} className="size-3.5 shrink-0" />
          </div>
          <div className="mt-3.5 rounded-lg bg-muted px-3 py-2">
            <div className="line-clamp-2 text-sm/5 font-medium [overflow-wrap:anywhere]">{record.title}</div>
            <div className="truncate text-xs/4 text-muted-foreground">{preview}</div>
          </div>
          <Textarea value={note} onChange={(event) => setNote(event.target.value)} rows={2} disabled={sending}
            placeholder={T.collector.forwardNote} aria-label={T.collector.forwardNote}
            className="mt-3 block max-h-[98px] resize-none overflow-y-auto leading-5 [field-sizing:content]" />
          {failed && <p role="alert" className="mt-2 text-sm text-destructive">{T.toast.failed}</p>}
        </div>
        <div className="mt-4 flex shrink-0 justify-end gap-2">
          <DialogClose asChild>
            <Button type="button" size="sm" variant="outline" className="rounded-full text-[13px]" disabled={sending}>{T.settings.memory.cancel}</Button>
          </DialogClose>
          <Button type="button" size="sm" className="min-w-[54px] rounded-full text-[13px]"
            disabled={sending} onClick={send} aria-label={T.collector.shareSession}>
            {sending ? <LoaderCircle className="animate-spin" aria-hidden="true" /> : T.collector.shareSession}
          </Button>
        </div>
      </DialogContent>
    </Dialog>
  );
}
