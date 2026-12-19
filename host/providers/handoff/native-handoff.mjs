import { providerFamily } from '../catalog.mjs';
import { scanSessionHistory } from '../../dsh-session-history.mjs';
import { INPUT_DELIVERY } from '../input-delivery.mjs';
import { planProviderSwitch, readThread } from './history.mjs';
import { handoffTurnOrdinal, nameOf } from './store.mjs';

const KNOWN = 500;

/**
 * Find the latest delivered turn's provider without cloning a live session or warming DSH's cold full-history cache.
 * Returns `{ turn, route, provider, model }`, `null` when scanned with no delivered turn, or `undefined` to fall back.
 */
export async function findLatestOwner({ id, persistence, live, signal }) {
  let candidate = null;
  let fallback = false;
  let confirmed = false;
  const scanned = await scanSessionHistory({
    id, persistence, live, signal, direction: 'backward',
    visit(page) {
      for (let i = page.length - 1; i >= 0; i--) {
        const event = page[i];
        const data = event?.data ?? {};
        if (event.type === INPUT_DELIVERY && data.provider && data.state === 'accepted') {
          if (!candidate) { fallback = true; return true; }
          continue;
        }
        if (!candidate && event.type === 'assistant/message') {
          const source = data.message?.source;
          if (!source?.provider) continue;
          if (typeof data.turn !== 'number' || typeof source.model !== 'string') { fallback = true; return true; }
          candidate = { turn: data.turn, route: providerFamily(source.provider), provider: source.provider, model: source.model };
          continue;
        }
        if (candidate && event.type === 'turn/start' && data.turn === candidate.turn) {
          confirmed = true;
          return true;
        }
      }
      return false;
    },
  });
  if (!scanned || fallback) return undefined;
  return confirmed ? candidate : (candidate ? undefined : null);
}

/**
 * T3 Code records a handoff for every provider switch, whoever the target is. `HarnessBridge` records the ones to a harness while it
 * delivers the history; DSH's own loop (DeepSeek) reads the whole conversation itself, so there is nothing to deliver, but the switch is
 * recorded the same way (status `native`): the message that carried it, the agent before and the one now. The desktop draws its line
 * from these records (ui/lib/context-handoff.js). Only an issue's session changes agents, so only those are looked at.
 *
 * `observe(session, event)` takes DSH's live session events; it returns the check it started (for tests), and never throws.
 * `selectionOf(sessionId)` -> `{ provider, model }` of the agent now, or null; `eventsOf(sessionId)` -> the stored events or undefined.
 *
 * `pendingOf(sessionId)`: the agent chosen now is not the one that last ran (produced a reply or accepted delivery) or completed
 * a handoff into this conversation, so the pending row stays visible until a handoff actually finishes rather than disappearing
 * on `turn/start` (e.g. a native-sync continuation turn for the previous harness, slow launch, or a turn that failed pre-delivery).
 * -> null, or `{ from, to }` (`{ route, provider, model }` each).
 */
export function createNativeHandoffs({ store, eventsOf, latestOwner, selectionOf, isIssueSession }) {
  const turns = new Map(); // session id -> the turn in progress: { turn, rpcIds, skip, record }
  const answered = new Map(); // session id -> { turn, route, provider, model } of the latest turn with a real reply
  const queues = new Map(); // session id -> the last check, so that they run one after another

  const bounded = (map, id, value) => {
    map.delete(id);
    map.set(id, value);
    while (map.size > KNOWN) map.delete(map.keys().next().value);
  };
  const enqueue = (id, task) => {
    const next = (queues.get(id) ?? Promise.resolve()).then(task).catch(() => {});
    queues.set(id, next);
    void next.then(() => { if (queues.get(id) === next) queues.delete(id); });
    return next;
  };

  async function ownerOf(id) {
    let owner = answered.get(id);
    if (!owner) {
      const scanned = typeof latestOwner === 'function' ? await latestOwner(id) : undefined;
      if (scanned !== undefined) {
        if (scanned) {
          owner = scanned;
          if (!answered.has(id)) bounded(answered, id, owner);
        }
      } else {
        const events = await eventsOf(id);
        const run = events ? readThread(events, `dsh:${id}`).runs.findLast((candidate) => candidate.delivered && candidate.route !== null) : undefined;
        if (run) {
          owner = { turn: run.ordinal ?? 0, route: run.route, provider: run.provider, model: run.model };
          if (!answered.has(id)) bounded(answered, id, owner);
        }
      }
    }
    const handoff = store.latestFor?.(id);
    const handoffTurn = handoffTurnOrdinal(handoff);
    if (handoff?.to?.route && (!owner || handoffTurn > owner.turn)) {
      return { turn: handoffTurn, route: handoff.to.route, provider: handoff.to.provider, model: handoff.to.model };
    }
    return owner ?? null;
  }

  async function settle(id, state) {
    if (state.skip) return;
    if (state.record) {
      // A second message that the same turn took in.
      state.record = store.save({ ...state.record, rpcIds: [...state.rpcIds] });
      return;
    }
    const selection = isIssueSession(id) ? selectionOf(id) : null;
    const route = selection ? providerFamily(selection.provider) : null;
    // A harness records its own handoffs; skip when DeepSeek already owns the latest delivered turn or completed handoff.
    if (route !== 'deepseek') { state.skip = true; return; }
    const owner = await ownerOf(id);
    if (!owner || owner.route === 'deepseek') { state.skip = true; return; }
    const events = await eventsOf(id);
    if (!events) { state.skip = true; return; }
    const plan = planProviderSwitch({ events, threadId: `dsh:${id}`, route, linked: true });
    if (!plan) { state.skip = true; return; }
    state.record = store.save({
      id: `${id}:${route}:${state.turn}`, sessionId: id, threadId: `dsh:${id}`, strategy: 'native_replay',
      coveredRunOrdinals: plan.coveredRunOrdinals, rpcIds: [...state.rpcIds],
      from: plan.from, to: { route, provider: selection.provider, model: selection.model },
      delivery: { nativeThreadId: id, status: 'native', runId: `turn-${state.turn}`, itemIds: [], omittedItemIds: [] },
    });
  }

  async function pendingOf(id) {
    if (!isIssueSession(id)) return null;
    const selection = selectionOf(id);
    if (!selection) return null;
    const route = providerFamily(selection.provider);
    const owner = await ownerOf(id);
    if (!owner || owner.route === route) return null;
    return { from: { route: owner.route, provider: owner.provider, model: owner.model }, to: { route, provider: selection.provider, model: selection.model } };
  }

  return {
    pendingOf,
    observe(session, event) {
      const id = session?.id;
      if (typeof id !== 'string' || !event) return undefined;
      try {
        if (event.type === 'turn/start') {
          turns.set(id, { turn: event.data?.turn, rpcIds: [], skip: false, record: null });
        } else if (event.type === 'assistant/message') {
          const source = event.data?.message?.source;
          if (!source?.provider) return undefined;
          const previous = answered.get(id);
          const turn = typeof event.data?.turn === 'number' ? event.data.turn : (turns.get(id)?.turn ?? previous?.turn ?? 0);
          if (!previous || turn >= previous.turn) {
            bounded(answered, id, { turn, route: providerFamily(source.provider), provider: source.provider, model: source.model });
          }
        } else if (event.type === 'user/message') {
          const state = turns.get(id);
          const source = event.data?.source;
          if (!state || state.skip || source?.kind !== 'user' || typeof source.rpcId !== 'string') return undefined;
          state.rpcIds.push(source.rpcId);
          return enqueue(id, () => settle(id, state));
        } else if (event.type === 'turn/end') {
          turns.delete(id);
        }
      } catch { /* a missing line is the only loss */ }
      return undefined;
    },
  };
}

/** The route: `{ sessionId }` -> `{ pending: { from, to } | null }`, the agents named as the model catalog names them. */
export async function handlePendingHandoff(pendingOf, request, { models } = {}) {
  try {
    const body = await request.json().catch(() => null);
    const sessionId = typeof body?.sessionId === 'string' ? body.sessionId : '';
    const pending = sessionId ? await pendingOf(sessionId) : null;
    if (!pending) return Response.json({ pending: null }, { headers: { 'cache-control': 'no-store' } });
    const catalog = await Promise.resolve(models?.()).catch(() => null);
    return Response.json({ pending: { from: nameOf(catalog, pending.from), to: nameOf(catalog, pending.to) } }, { headers: { 'cache-control': 'no-store' } });
  } catch (error) {
    return Response.json({ error: error instanceof Error ? error.message : String(error) }, { status: 400, headers: { 'cache-control': 'no-store' } });
  }
}
