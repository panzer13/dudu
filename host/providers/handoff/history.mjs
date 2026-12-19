// A DSH session read as T3 Code's thread: its turns are T3's runs (numbered across providers), the events of a turn are its turn
// items, and the provider switch plan is T3's (apps/server/src/orchestration-v2/Orchestrator.ts, message dispatch, pingdotgg/t3code
// @ ab70fea2): which finished runs the target provider has not seen, and whether it gets them all or only the delta.
import { providerFamily } from '../catalog.mjs';
import { INPUT_DELIVERY } from '../input-delivery.mjs';

const text = (content) => (Array.isArray(content) ? content : []).filter((block) => block?.type === 'text' && typeof block.text === 'string').map((block) => block.text).join('').trim();
const parse = (raw) => { try { return typeof raw === 'string' ? JSON.parse(raw) : raw ?? {}; } catch { return {}; } };
// A harness's mirrored tools carry its own names (Bash, shell, exec_command…); DSH's own are bash and edit/write.
const COMMAND_TOOL = /bash|shell|exec|command|terminal/i;
const EDIT_TOOL = /edit|write|patch|create|str_replace/i;
const commandOf = (args) => [args?.command, args?.cmd, args?.script].find((value) => typeof value === 'string' && value.trim())
  ?? (Array.isArray(args?.command) ? args.command.join(' ') : undefined);
const editedPathOf = (name, args) => (EDIT_TOOL.test(name ?? '') ? [args?.file_path, args?.path, args?.filePath].find((value) => typeof value === 'string' && value.trim()) : undefined);
const STATUS = { completed: 'completed', error: 'failed', aborted: 'interrupted' };

/** T3's isHandoffSourceRun: a run that reached a provider and ended. */
export const isHandoffSourceRun = (run) => run.status === 'completed' || run.status === 'failed' || run.status === 'interrupted';

/**
 * The session's runs, oldest first ({ id, ordinal, status, route, provider, model, nativeSessionId, delivered }), and its turn items
 * ({ id: 'e<seq>', type, threadId, runId, providerThreadId, status, ... } in T3's item kinds). `threadId` is the session's key.
 */
export function readThread(events, threadId) {
  const runs = [];
  const items = [];
  const calls = new Map();
  let selected;
  let current;
  let queued = [];
  const providerThread = (run) => (run?.nativeSessionId ? `${run.route}:${run.nativeSessionId}` : run?.route ?? null);
  let index = -1;
  const push = (run, event, fields) => {
    const item = { id: `e${event.seq ?? index}`, threadId, runId: run?.id ?? null, providerThreadId: providerThread(run), status: 'completed', ...fields };
    items.push(item);
    return item;
  };
  for (const event of events ?? []) {
    index += 1;
    const data = event?.data ?? {};
    // The harness that took a turn's input (input-delivery.mjs receipts) ran it, even before it answered.
    if (event.type === INPUT_DELIVERY && data.provider) {
      const run = runs.find((candidate) => candidate.ordinal === data.turn) ?? current;
      if (run && ['accepted', 'ambiguous'].includes(data.state)) {
        run.route = providerFamily(data.provider);
        run.provider = data.provider;
        if (typeof data.nativeSessionId === 'string') run.nativeSessionId = data.nativeSessionId;
        if (data.state === 'accepted') run.delivered = true;
      }
      continue;
    }
    if (event.type === 'model/selection' && data.provider) selected = { provider: data.provider, model: data.model };
    if (event.type === 'request/header' && data.header?.config?.provider) selected = { provider: data.header.config.provider, model: data.header.config.model ?? selected?.model };
    if (event.type === 'turn/start') {
      current = {
        id: `turn-${data.turn}`, ordinal: data.turn, status: 'running', provider: selected?.provider ?? null, model: selected?.model ?? null,
        route: selected?.provider ? providerFamily(selected.provider) : null, nativeSessionId: null, delivered: false,
      };
      runs.push(current);
      // What the owner sent before the turn started belongs to it.
      for (const pending of queued) { pending.runId = current.id; pending.providerThreadId = providerThread(current); }
      queued = [];
      continue;
    }
    if (event.type === 'user/message' && data.role === 'user' && data.source?.kind === 'user') {
      const body = text(data.content);
      if (!body) continue;
      const item = push(current?.status === 'running' ? current : null, event, { type: 'user_message', text: body, messageId: data.id, rpcId: data.source?.rpcId });
      if (!current || current.status !== 'running') queued.push(item);
      continue;
    }
    const run = runs.find((candidate) => candidate.ordinal === data.turn) ?? current;
    if (event.type === 'assistant/message') {
      const message = data.message ?? {};
      const source = message.source;
      if (run && source?.provider) {
        run.provider = source.provider;
        run.model = source.model ?? run.model;
        run.route = providerFamily(source.provider);
        if (typeof source.replayState?.nativeSessionId === 'string') run.nativeSessionId = source.replayState.nativeSessionId;
        run.delivered = true;
      }
      const body = text(message.content);
      if (body) push(run, event, { type: 'assistant_message', text: body });
      for (const block of message.content ?? []) {
        if (block?.type === 'tool-call' && block.id) calls.set(block.id, { name: block.name, args: parse(block.arguments) });
      }
    } else if (event.type === 'tool/call' && data.callId) {
      calls.set(data.callId, { name: data.name, args: parse(data.arguments) });
    } else if (event.type === 'tool/result' && event.surfaceOp === 'append') {
      const message = data.message ?? {};
      const call = calls.get(message.toolCallId ?? message.source?.callId);
      if (!call) continue;
      const status = message.isError === true ? 'failed' : 'completed';
      const path = editedPathOf(call.name, call.args);
      const command = COMMAND_TOOL.test(call.name ?? '') ? commandOf(call.args) : undefined;
      if (path) push(run, event, { status, type: 'file_change', fileName: path });
      else if (command) push(run, event, { status, type: 'command_execution', input: command, output: text(message.content) });
    } else if (event.type === 'turn/end' && run) {
      run.status = STATUS[data.reason?.kind] ?? 'completed';
      if (data.reason?.kind === 'error') {
        const message = data.reason.error?.message ?? data.reason.message;
        if (message) push(run, event, { status: 'failed', type: 'error', failure: { message } });
      } else if (data.reason?.kind === 'aborted') {
        push(run, event, { type: 'run_interrupt_result', message: 'The run was interrupted.' });
      }
      if (run === current) current = null;
    }
  }
  return { runs, items };
}

/**
 * T3's provider switch at message dispatch: the finished runs after the target's last delivered run, up to the latest finished run;
 * none when that run was the target's own. `linked` (the target has a native session for this conversation) makes it a delta.
 * `fresh` is T3's recovery summary (ProviderTurnStartService `prepareRecoveryHandoff`): the target goes to a new native session, so
 * every finished run goes with it, the target's own included.
 * -> null, or { strategy, coveredRunOrdinals, from, fromProviderThreadIds, runs, items }
 */
export function planProviderSwitch({ events, threadId, route, linked, fresh = false }) {
  const { runs, items } = readThread(events, threadId);
  // A turn whose provider the session does not show (no selection, no answer, no receipt) is not another agent's: T3's runs
  // always name theirs, and a guess would hand a conversation its own turns.
  const sources = runs.filter((run) => isHandoffSourceRun(run) && run.route !== null);
  const latest = sources.findLast((run) => run.delivered);
  if (!latest || latest.route === route) return null;
  const targetLast = runs.findLast((run) => isHandoffSourceRun(run) && run.route === route && (run.status === 'completed' || run.delivered));
  const covered = sources.filter((run) => run.ordinal > (fresh ? 0 : targetLast?.ordinal ?? 0) && run.ordinal <= sources.at(-1).ordinal);
  if (!covered.length) return null;
  const coveredIds = new Set(covered.map((run) => run.id));
  return {
    strategy: linked && !fresh ? 'delta_since_target_last_seen' : 'full_thread_summary',
    coveredRunOrdinals: { from: covered[0].ordinal, to: covered.at(-1).ordinal },
    from: { route: latest.route, provider: latest.provider, model: latest.model },
    fromProviderThreadIds: [...new Set(covered.flatMap((run) => (run.nativeSessionId ? [`${run.route}:${run.nativeSessionId}`] : [])))],
    runs,
    items: items.filter((item) => coveredIds.has(item.runId)),
  };
}
