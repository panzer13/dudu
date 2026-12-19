// T3 Code's two "Context handoff" rows (apps/web/src/components/chat/V2LifecycleRow.tsx HandoffRow over TimelineSystemDivider, and the
// footer of ChatView.tsx, pingdotgg/t3code @ ab70fea2): ⇄ 待交接 / 已交接, the previous model → the new one, across the whole width of the
// conversation with a rule on each side.
//   已交接  above the message that carried the handoff. The bridge records which message that was (its rpcId, host/providers/handoff/store.mjs);
//           this reads them from /api/dudu/context-handoff/list.
//   待交接  right after the last message of the conversation (T3: the footer of its timeline) from the moment another agent is chosen until
//           the message that carries the handoff begins: /api/dudu/context-handoff/pending, asked again every moment. DSH has no seat
//           after a conversation's last row, so the row is put there: appended to the end of the chat flow (the same lane as the
//           messages), kept last while the flow changes. Where the flow cannot be found (DSH changed its page marks) nothing is shown.
// A DSH without the slots shows nothing.
import { createPortal } from 'react-dom';
import { ArrowRight, ArrowRightLeft } from 'lucide-react';
import { T } from '../strings.js';
import { AgentLogo } from '../issues/AgentLogo.jsx';

// A row that mounts after the first read (a message just sent) looks again soon, then less often: the record is written when its turn starts.
const DELAYS = [500, 1000, 1500, 2500, 3000, 3000, 3000, 3000, 3000, 3000, 3000, 3000];
const PENDING_MS = 1500;

const STYLE = `
.dudu-handoffLine{align-self:stretch;display:flex;min-width:0;align-items:center;gap:8px;padding:8px 0;color:var(--dsw-alias-label-tertiary);font-size:12px;line-height:16px}
.dudu-handoffLine::before,.dudu-handoffLine::after{content:"";flex:1;height:1px;background:var(--dsw-alias-border-l2)}
.dudu-handoffLabel{display:inline-flex;align-items:center;gap:6px;font-weight:500;white-space:nowrap}
.dudu-handoffDetail{display:inline-flex;min-width:0;align-items:center;gap:6px;white-space:nowrap}
.dudu-handoffEndpoint{display:inline-flex;min-width:0;align-items:center;gap:6px;color:var(--dsw-alias-label-primary);--dudu-chatgpt-color:var(--dsw-alias-label-primary)}
.dudu-handoffLine svg{width:12px;height:12px;flex:none}
.dudu-handoffEndpoint .dudu-handoffMark{width:14px;height:14px;display:block;flex:none}
`;

// rpcId -> the handoff it carried.
const cache = { byRpcId: new Map(), loadedAt: 0, inflight: null, listeners: new Set() };
function refresh() {
  cache.inflight ??= fetch('/api/dudu/context-handoff/list', { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}' })
    .then((response) => response.json())
    .then((data) => {
      const next = new Map();
      for (const handoff of data?.handoffs ?? []) for (const rpcId of handoff.rpcIds ?? []) next.set(rpcId, handoff);
      cache.byRpcId = next;
      cache.loadedAt ||= Date.now();
      for (const listener of cache.listeners) listener();
    })
    .catch(() => {})
    .finally(() => { cache.inflight = null; });
  return cache.inflight;
}

// An agent: its mark, then its name in the label colour, the same for every agent (owner, 2026-12-09: the names are ink on the Desktop and on both phones).
function Endpoint({ createElement: h, side }) {
  const family = side?.route ?? side?.provider;
  return h('span', { className: 'dudu-handoffEndpoint' }, [
    h(AgentLogo, { key: 'mark', agent: family, className: 'size-3.5 dudu-handoffMark' }),
    h('span', { key: 'name' }, side?.name ?? side?.model ?? family),
  ]);
}

// One row: the word, then the agent before and the agent now.
function Line({ createElement: h, word, record }) {
  return h('div', { className: 'dudu-handoffLine', role: 'note', 'aria-label': `${word} ${record.from?.name ?? ''} → ${record.to.name ?? ''}` }, [
    h('span', { key: 'label', className: 'dudu-handoffLabel' }, [h(ArrowRightLeft, { key: 'icon', 'aria-hidden': true }), h('span', { key: 'word' }, word)]),
    h('span', { key: 'detail', className: 'dudu-handoffDetail' }, [
      ...(record.from ? [h(Endpoint, { key: 'from', createElement: h, side: record.from }), h(ArrowRight, { key: 'arrow', 'aria-hidden': true })] : []),
      h(Endpoint, { key: 'to', createElement: h, side: record.to }),
    ]),
  ]);
}

function HandoffLine({ createElement: h, useState, useEffect, rpcId }) {
  const [, rerender] = useState(0);
  useEffect(() => {
    const listener = () => rerender((n) => n + 1);
    cache.listeners.add(listener);
    const mountedAt = Date.now();
    let tries = 0;
    let timer;
    const look = () => {
      if (cache.byRpcId.has(rpcId)) return;
      void refresh().then(() => {
        // A row on the page when it was first read is history: one read answers it.
        if (cache.byRpcId.has(rpcId) || mountedAt <= cache.loadedAt + 1000 || tries >= DELAYS.length) return;
        timer = setTimeout(look, DELAYS[tries++]);
      });
    };
    look();
    return () => { cache.listeners.delete(listener); clearTimeout(timer); };
  }, [rpcId]);
  const record = cache.byRpcId.get(rpcId);
  return record?.to ? h(Line, { createElement: h, word: T.handoff.done, record }) : null;
}

// The handoffs of one conversation that the page has read.
const recordsOf = (sessionId) => new Set([...cache.byRpcId.values()].filter((record) => record.sessionId === sessionId).map((record) => record.id));

function PendingLine({ createElement: h, useState, useEffect, useRef, sessionId }) {
  const [pending, setPending] = useState(null);
  const [host, setHost] = useState(null);
  const anchor = useRef(null);
  // The handoffs the page knew when the row was drawn, and whether a new one has already taken its place.
  const known = useRef(null);
  const replaced = useRef(false);
  useEffect(() => {
    setPending(null);
    known.current = null;
    replaced.current = false;
    if (typeof sessionId !== 'string' || !sessionId) return undefined;
    let alive = true;
    let hadPending = false;
    let timer;
    const look = async () => {
      if (!document.hidden) {
        try {
          const response = await fetch('/api/dudu/context-handoff/pending', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ sessionId }) });
          const data = await response.json();
          const next = data?.pending ?? null;
          if (!next && hadPending) await refresh();
          // A row that is about to be drawn first notes which handoffs exist, so that the one it waits for can be told from them.
          if (next && !hadPending) {
            known.current = null; // not told while the page reads, the handoffs it reads then are the ones to tell the new one from
            replaced.current = false;
            await refresh();
            known.current = recordsOf(sessionId);
          }
          if (!next) { known.current = null; replaced.current = false; }
          if (alive) {
            hadPending = Boolean(next);
            setPending(next && !replaced.current ? next : null);
          }
        } catch { /* the row stays as it was */ }
      }
      if (alive) timer = setTimeout(look, PENDING_MS);
    };
    void look();
    // T3 never shows its footer beside the handoff row it turned into (its pending handoff is read from the same state that holds the row). Here the two are read apart, and this
    // row is asked again only every PENDING_MS: the moment the page learns of the handoff that the message carried, this row goes too.
    const listener = () => {
      if (replaced.current || !known.current || ![...recordsOf(sessionId)].some((id) => !known.current.has(id))) return;
      replaced.current = true;
      setPending(null);
    };
    cache.listeners.add(listener);
    return () => { alive = false; clearTimeout(timer); cache.listeners.delete(listener); };
  }, [sessionId]);
  const shown = Boolean(pending?.to);
  useEffect(() => {
    // The end of this conversation's flow (the first [data-chat-flow] is the main one; the steps of a turn nest their own).
    const content = shown ? anchor.current?.closest('[data-conversation-content]') : null;
    if (!content) { setHost(null); return undefined; }
    const element = document.createElement('div');
    element.setAttribute('data-dudu-handoff-pending', '');
    let flow = null;
    const place = () => {
      if (flow?.isConnected && flow.lastElementChild === element) return;
      flow = content.querySelector('[data-chat-flow]');
      if (flow) flow.appendChild(element); else element.remove();
    };
    place();
    const observer = new MutationObserver(place);
    observer.observe(content, { childList: true, subtree: true });
    // Not attached while there is no flow: the row is then drawn into an element nobody sees.
    setHost(element);
    return () => { observer.disconnect(); element.remove(); setHost(null); };
  }, [shown]);
  const line = shown && host ? createPortal(h(Line, { createElement: h, word: T.handoff.pending, record: pending }), host, 'pending') : null;
  return [h('span', { key: 'anchor', ref: anchor, hidden: true }), line];
}

export function installContextHandoff(ctx, { createElement: h, useState, useEffect, useRef }) {
  const before = 'conversation.chat.user.before';
  const dock = 'conversation.input.dock';
  const style = document.createElement('style');
  style.textContent = STYLE;
  document.head.appendChild(style);
  // `inject` waits until a slot exists (a conversation is on the page) and does nothing on a DSH that has none.
  // Every message the owner sent may have carried a handoff; the row draws nothing for one that did not. Late in the chain, so a
  // decoration of DSH's own (a shared session's origin) keeps its place.
  const disposers = [
    ctx.slots.inject(before, () => ctx.slots.register({
      name: before, id: 'dudu:context-handoff', priority: 1000, registrant: 'dudu:context-handoff',
      select: (owner) => (owner?.kind === 'user' && typeof owner.source?.rpcId === 'string' ? owner.source.rpcId : null),
    }, (props) => h(HandoffLine, { createElement: h, useState, useEffect, rpcId: props.matched }))),
    // The seat above the composer only holds this row's controller: the row itself is drawn at the end of the conversation.
    ctx.slots.inject(dock, () => ctx.slots.register({ name: dock, id: 'dudu:handoff-pending', order: -100 },
      (props) => h(PendingLine, { createElement: h, useState, useEffect, useRef, sessionId: props.sessionId }))),
  ];
  return () => { for (const dispose of disposers) dispose(); style.remove(); };
}
