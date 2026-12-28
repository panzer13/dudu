import { providerFamily } from '../catalog.mjs';
import { QUESTION_CALL } from '../drivers/codex-tools.mjs';
import { buildSessionEvents } from './session-events.mjs';
import { canReadSessionHistory, readSessionHistory, scanSessionHistory } from '../../dsh-session-history.mjs';
import { IMAGE_MARKER, userContent } from './images.mjs';

// What DSH writes as a user message for its own models, not for the harness: the person did not type it and the harness's store does not have it. Anything else (what was typed,
// a skill's expansion, a prompt the plugin sent for them) is a message both sides must agree on.
const DSH_CONTEXT = new Set(['time-context', 'runtime-context', 'agent-instructions', 'skill-catalog', 'model-selection', 'user-approval', 'repeat-tool-reminder']);
const typed = (event) => event.type === 'user/message' && event.surfaceOp === 'append' && !DSH_CONTEXT.has(event.data?.source?.kind);
const SYNC_EVENTS = new Set(['user/message', 'assistant/message', 'turn/start', 'turn/end', 'request/header', 'model/selection', 'step/start', 'step/end']);
const SYNC_PAGE_EVENTS = 128;
const SYNC_LOOKBACK_EVENTS = 8192;

// A question of Codex's own tool: DSH has the call, Codex's store does not, so the two sides are compared without it.
const unstored = (block) => block.type === 'tool-call' && block.name === QUESTION_CALL;

function reconciliationEvent(event) {
  if (event.type === 'user/message' && Array.isArray(event.data.content)) {
    const content = event.data.content.map((block) => block.type === 'text' ? { type: 'text', text: block.text } : { type: block.type });
    return { ...event, data: { ...event.data, content } };
  }
  if (event.type !== 'assistant/message') return event;
  const { content, source } = event.data.message;
  const blocks = content.filter((block) => !unstored(block)).map((block) => {
    if (block.type === 'tool-call') return { type: block.type, id: block.id };
    if (block.type === 'text') return { type: block.type, text: block.text };
    return { type: block.type };
  });
  const replayState = source.replayState;
  const origin = { provider: source.provider, model: source.model,
    ...(replayState ? { replayState: { nativeTurnId: replayState.nativeTurnId, nativeComplete: replayState.nativeComplete } } : {}),
  };
  return { ...event, data: { turn: event.data.turn, step: event.data.step, message: { content: blocks, source: origin } } };
}

/** Read from the stored head back to the start of the newest imported user's turn. */
export async function readIndexedSyncTail(store, sessionId, prefix) {
  if (typeof store.openAtRevision !== 'function') return undefined;
  const snapshot = await store.stat(sessionId);
  const count = snapshot?.eventCount;
  if (!Number.isSafeInteger(count) || count < 0) return undefined;
  const handle = await store.openAtRevision(sessionId, 'read', snapshot.revision);
  if (!handle) return (await store.stat(sessionId))?.revision === snapshot.revision ? undefined : { reason: 'busy' };
  const events = [];
  let anchor;
  let lastTime = 0;
  const window = () => ({ storeIdentity: store.identity, revision: snapshot.revision, count, lastTime, events: events.reverse(), anchor });
  try {
    const floor = Math.max(0, count - SYNC_LOOKBACK_EVENTS);
    for (let end = count; end > floor;) {
      const start = Math.max(floor, end - SYNC_PAGE_EVENTS);
      const { events: page } = await handle.read(start, end - start);
      if (page.length !== end - start) return { reason: 'busy' };
      if (end === count) lastTime = page.at(-1).time;
      for (let i = page.length - 1; i >= 0; i--) {
        const event = page[i];
        if (SYNC_EVENTS.has(event.type)) events.push(reconciliationEvent(event));
        if (!anchor && typed(event) && typeof event.data.id === 'string' && event.data.id.startsWith(prefix)) {
          anchor = { uuid: event.data.id.slice(prefix.length), seq: event.seq };
        }
        if (anchor && event.type === 'turn/start') return window();
      }
      end = start;
    }
    if (floor === 0 && anchor) return window();
    return { reason: floor === 0 ? 'no-imported-message' : 'target-tail-too-large' };
  } catch (error) {
    if (error?.code === 'SESSION_STORAGE_REVISION_CHANGED') return { reason: 'busy' };
    throw error;
  } finally {
    await handle.close();
  }
}

// DSH and the harness may put pictures on either side of the words, and older imports may only have a marker for a picture.
// Match the words and the number of pictures independently of their order.
const promptOf = (content) => {
  const blocks = typeof content === 'string' ? [{ type: 'text', text: content }] : (content ?? []);
  const text = blocks.map((block) => (block.type === 'text' ? block.text : '')).join('\n');
  const parts = text.split(IMAGE_MARKER);
  const words = parts.join(' ').replace(/\s+/g, ' ').trim();
  const pictures = blocks.filter((block) => block.type === 'image').length + parts.length - 1;
  return JSON.stringify([words, pictures]);
};
const supported = (block) => ['text', 'reasoning', 'tool-call'].includes(block.type);

// The TUI can finish the answer that was already imported. Consume its existing blocks, including a partial text block,
// before adding the rest. A different branch or a source behind DSH is left alone.
function remainingSteps(turn, events, known) {
  const seen = events.flatMap((event) => event.type === 'assistant/message'
    ? event.data.message.content.filter((block) => supported(block) && !unstored(block)).map((block) => ({ ...block }))
    : []);
  const steps = [];
  for (const step of turn.steps) {
    let input = step.input;
    // DSH writes a message typed in the middle where it arrived, at the step that began then; Claude Code at the request that took it up, which can be several steps later. A message DSH has
    // (`known`: `nativeUpdates` paired it) is not said again wherever the store puts it, and where DSH already has this step's words the message is behind them; any other is new.
    if (input && (seen.length || known?.has(input))) input = undefined;
    const blocks = [];
    for (const original of step.blocks) {
      let block = { ...original };
      while (seen.length && block) {
        const old = seen[0];
        // What the model thought is not what the two sides have to agree on: a store keeps a summary of it, DSH what streamed, and they differ in wording and in where they put it. A thought is
        // never new in what DSH already has, and one that DSH has and the store lacks goes; the words and the calls decide.
        if (block.type === 'reasoning') { if (old.type === 'reasoning') seen.shift(); block = null; continue; }
        if (old.type === 'reasoning') { seen.shift(); continue; }
        if (old.type !== block.type) return null;
        // DSH puts a paragraph break in front of an answer that continues a turn it resumed; the store has the words alone.
        if (old.type === 'text' && old.text.startsWith('\n') && !block.text.startsWith('\n')) {
          old.text = old.text.replace(/^\n+/, '');
          if (!old.text) { seen.shift(); continue; }
        }
        if (block.type === 'tool-call') {
          if (old.id !== block.id) return null;
          seen.shift();
          block = null;
        } else if (old.text.startsWith(block.text)) {
          old.text = old.text.slice(block.text.length);
          if (!old.text) seen.shift();
          block = null;
        } else if (block.text.startsWith(old.text)) {
          block.text = block.text.slice(old.text.length);
          seen.shift();
        } else return null;
      }
      if (block && (block.type === 'tool-call' || block.text)) blocks.push(block);
    }
    if (input || blocks.length) steps.push({ ...step, input, blocks });
  }
  return seen.length ? null : steps;
}

/** An unfinished tool call is published only when its real result is available. */
function available(turn) {
  const steps = [];
  for (const step of turn.steps) {
    const pending = step.blocks.findIndex((block) => block.type === 'tool-call' && !turn.results.has(block.id));
    const blocks = turn.complete === false && pending >= 0 ? step.blocks.slice(0, pending) : step.blocks;
    if (step.input || blocks.length) steps.push({ ...step, blocks, ...(turn.complete === false ? { usage: undefined } : {}) });
    if (turn.complete === false && pending >= 0) break;
  }
  return { ...turn, steps };
}

const openTurn = (events) => {
  const start = events.findLast((event) => event.type === 'turn/start');
  return start && start.seq > (events.findLast((event) => event.type === 'turn/end')?.seq ?? -1) ? start : null;
};
const openTurnAfter = (events, updates) => openTurn(updates) ?? (updates.some((event) => event.type === 'turn/end') ? null : openTurn(events));

/** Append only native history after the last shared user turn. Existing DSH events are never rewritten. */
export function nativeUpdates({ events, history, route, sessionId, window, meta }) {
  history = { ...history, turns: history.turns.map(available) };
  const users = events.filter(typed);
  if (!history.turns.length) return [];
  // A history that is only the end of the conversation (`partial`: a long one is read from its end) is matched against the end of what DSH has. From the start, its first
  // prompt would match an earlier, identical one ("go on") and the update would be missed.
  const inputs = history.turns.reduce((count, item) => count + 1 + item.steps.filter((step) => step.input).length, 0);
  let cursor = history.partial && !window ? Math.max(0, users.length - inputs) : 0;
  let matched = -1;
  let last;
  let first;
  let matchedAnchor = !window;
  const known = new Set();
  const findUser = (value) => {
    const prompt = promptOf(userContent(value));
    return users.findIndex((event, i) => i >= cursor
      && (!window || (event.seq === window.anchor.seq) === (value.id === window.anchor.uuid))
      && promptOf(event.data.content) === prompt);
  };
  for (let index = 0; index < history.turns.length; index++) {
    const turn = history.turns[index];
    const found = findUser(turn);
    if (found < 0) continue;
    cursor = found + 1;
    matched = index;
    first = last = users[found];
    if (window && first.seq === window.anchor.seq) matchedAnchor = true;
    for (const { input } of turn.steps) {
      if (!input) continue;
      const next = findUser(input);
      if (next < 0) break;
      cursor = next + 1;
      last = users[next];
      if (window && last.seq === window.anchor.seq) matchedAnchor = true;
      known.add(input);
    }
  }
  // DSH has an input not yet visible in the TUI store, or the TUI was rewound onto another branch.
  if (users.length && (!last || last !== users.at(-1))) return [];
  if (!matchedAnchor) return [];
  const opened = openTurn(events);
  if (opened && (!first || opened.seq < first.seq && events.findLast((event) => event.type === 'request/header')?.seq > first.seq)) return [];
  const steps = first ? remainingSteps(history.turns[matched], events.filter((event) => event.seq > first.seq), known) : [];
  if (!steps) return [];
  const previousEnd = events.findLast((event) => event.type === 'turn/end');
  const previousReply = events.findLast((event) => event.type === 'assistant/message')?.data.message.source.replayState;
  const recovered = first && !opened && previousEnd?.data.reason.kind === 'interrupted' &&
    (previousReply?.nativeComplete === false && previousReply.nativeTurnId === history.turns[matched].id ||
      first.data.id === `dudu-native:${route}:${history.id}:${history.turns[matched].id}` && history.turns[matched].complete === false);
  const turns = first ? [
    ...(steps.length || recovered || opened && history.turns[matched].complete !== false
      ? [{ ...history.turns[matched], continuation: true, steps }] : []),
    ...history.turns.slice(matched + 1),
  ] : history.turns;
  if (!turns.length) return [];
  const selection = events.findLast((event) => event.type === 'model/selection' && event.data?.provider && providerFamily(event.data.provider) === route)?.data;
  const replied = events.findLast((event) => event.type === 'assistant/message' && event.data?.message?.source?.provider && providerFamily(event.data.message.source.provider) === route)?.data?.message?.source;
  const turnOffset = Math.max(meta?.maxTurn ?? 0, events.reduce((number, event) => Math.max(number, event.data?.turn ?? 0), 0));
  const hasSurfaceOp = meta?.hasSurfaceOp ?? events.some((event) => event.surfaceOp);
  return buildSessionEvents({
    history: { ...history, turns }, route, sessionId, model: selection?.model ?? replied?.model ?? history.model ?? 'default',
    configure: false, reserveHead: !hasSurfaceOp,
    offset: meta?.count ?? window?.count ?? events.length, turnOffset, after: meta?.lastTime ?? window?.lastTime ?? events.at(-1)?.time ?? 0,
    ...(opened ? { resume: { step: events.reduce((number, event) => event.data?.turn === opened.data.turn ? Math.max(number, event.data.step ?? 0) : number, 0) } } : {}),
  }).events;
}

/** Whether the agent of a session that is live in DSH is working (or waiting for an answer): its session is not to be synchronized now. */
export const busy = (live) => Boolean(live) && live.status !== 'idle';

/**
 * A synchronization that is put off says why: `unsupported` when this DSH cannot be synchronized into at all (no way to read a session's history, no way to hold the
 * session, a reservation of another shape), which no amount of waiting changes; anything else is for the moment (`busy`), and is tried again soon.
 */
const putOff = (reason = 'busy') => ({ deferred: true, reason });

/** Use the live Session's publication path when attached; cold sessions use an exclusively owned persistence handle. */
export function createNativeSync({ persistence, controller = () => undefined, query = () => undefined, agents = () => undefined, refresh, onHistoryAppended, pollMs = 5000 }) {
  const held = new Map();
  return async ({ sessionId, history, route, checkpoint, window }) => {
    let live = agents()?.get(sessionId);
    const store = persistence();
    // Attach before publishing an open tail: the standard resume path otherwise treats it as a crash.
    if (!live && history.turns.some((turn) => turn.complete === false)) {
      const resolved = await controller()?.resolveAgent?.(sessionId);
      live = resolved?.agent ?? agents()?.get(sessionId);
      if (!live) return putOff();
    }
    if (live) {
      if (busy(live)) return putOff();
      const append = async (owner) => {
        const { signal } = owner;
        const services = { controller: controller(), query: query() };
        let events;
        let meta;
        const syncEvents = [];
        let hasSurfaceOp = false;
        let lastTime = 0;
        let maxTurn = 0;
        const scanned = await scanSessionHistory({
          id: sessionId,
          live: () => live.session,
          signal,
          direction: 'forward',
          visit(page) {
            for (const event of page) {
              if (event.surfaceOp) hasSurfaceOp = true;
              if (Number.isFinite(event.time)) lastTime = event.time;
              if (typeof event.data?.turn === 'number' && event.data.turn > maxTurn) maxTurn = event.data.turn;
              if (SYNC_EVENTS.has(event.type)) syncEvents.push(reconciliationEvent(event));
            }
            return false;
          },
        });
        if (scanned) {
          events = syncEvents;
          meta = { count: scanned.count, lastTime, hasSurfaceOp, maxTurn };
        } else {
          if (!canReadSessionHistory(services)) return putOff('unsupported');
          const inspected = await readSessionHistory(services, sessionId);
          if (!inspected) return putOff();
          events = inspected.events;
          meta = { count: inspected.events.length };
        }
        if (signal?.aborted || live.status !== 'idle' || live.session.seq !== meta.count) return putOff();
        const updates = nativeUpdates({ events, history, route, sessionId, meta });
        // DSH rc.5 keeps a separate turn counter in its maintenance reservation. Its public append path updates projections,
        // but not that counter. Refuse other driver shapes rather than let the next prompt reuse an imported turn number.
        const reservation = live.phase;
        if (reservation?.kind !== 'maintenance' || !Number.isSafeInteger(reservation.lastTurn) ||
            Object.getOwnPropertyDescriptor(reservation, 'lastTurn')?.writable !== true) return putOff('unsupported');
        for (const event of updates) {
          const opts = event.surfaceOp ? { surfaceOp: event.surfaceOp, ...(event.sourceEventSeqs ? { sourceEventSeqs: event.sourceEventSeqs } : {}) } : undefined;
          if (opts) live.session.append(event.type, event.data, opts);
          else live.session.append(event.type, event.data);
          if (event.type === 'turn/start') reservation.lastTurn = Math.max(reservation.lastTurn, event.data.turn);
        }
        owner.open = openTurnAfter(events, updates);
        if (updates.length) {
          await store.flush?.();
          onHistoryAppended?.(sessionId, updates);
        }
        if (!owner.open) owner.release.resolve();
        return { updated: updates.length > 0 };
      };
      const owned = held.get(sessionId);
      if (owned?.live === live) return append(owned);
      if (typeof live.runMaintenance !== 'function') return putOff('unsupported');
      if (live.phase?.kind === 'maintenance') return putOff();
      const ready = Promise.withResolvers();
      const job = live.runMaintenance(async (signal) => {
        const owner = { live, signal, release: Promise.withResolvers(), open: null };
        held.set(sessionId, owner);
        const release = () => owner.release.resolve();
        signal?.addEventListener('abort', release, { once: true });
        // New DSH input ends observation before its own loop starts. Never leave an orphaned native turn blocking input.
        const unsubscribe = live.ctx?.on?.('agent/inbox/inserted', release);
        let timer;
        try {
          ready.resolve(await append(owner));
          if (owner.open) {
            if (refresh) {
              timer = setInterval(() => { void Promise.resolve(refresh({ sessionId, history, route })).catch(() => {}); }, pollMs);
              timer.unref?.();
            }
            await owner.release.promise;
          }
        } finally {
          clearInterval(timer);
          unsubscribe?.();
          signal?.removeEventListener('abort', release);
          if (owner.open) {
            live.session.append('turn/end', { turn: owner.open.data.turn, reason: { kind: 'interrupted' } });
            await store.flush?.();
          }
          if (held.get(sessionId) === owner) held.delete(sessionId);
        }
      });
      void job.catch(ready.reject);
      return ready.promise;
    }
    let handle;
    try {
      if (window && store.identity !== window.storeIdentity) return putOff();
      handle = window ? await store.openAtRevision(sessionId, 'write', window.revision) : await store.open(sessionId, 'write');
    } catch (error) {
      if (window && error?.name === 'SessionAlreadyOwnedError') return putOff();
      throw error;
    }
    if (!handle) return putOff();
    try {
      // A resume may have started while the persistence writer was being acquired.
      if (agents()?.get(sessionId)) return putOff();
      const events = window?.events ?? (await handle.read()).events;
      const updates = nativeUpdates({ events, history, route, sessionId, window });
      if (updates.length) {
        await handle.append(updates);
        await handle.flush();
        onHistoryAppended?.(sessionId, updates);
      }
      // Optional derived-cache barrier, while this handle still owns the exact journal.
      await checkpoint?.();
      return { updated: updates.length > 0 };
    } finally { await handle.close(); }
  };
}
