import { harnessError } from '../harness-bridge.mjs';
import { MAX_OUTPUT, OarNormalizer, createOarProvider, parseInput } from '../oar.mjs';
import {
  antigravityRuntime, classifyTool, codebuddyRuntime, devinRuntime, factoryRuntime, grokRuntime, kimiRuntime, opencodeRuntime, qoderRuntime, qwenRuntime,
} from '../oar-runtimes.mjs';
import { canonicalInput, fallbackSpecOf, kindOf, mirrorName, toolSpecs } from './universal-tools.mjs';
import { removeAntigravityListings } from '../listing-leftovers.mjs';
import { antigravityModelsMark } from './antigravity-models.mjs';
import { withAntigravityActivity } from './antigravity-activity.mjs';

// Grok, Kimi, OpenCode, Antigravity, CodeBuddy, Devin, Factory, Qwen and Qoder through OAR. They differ in how OAR reaches them (the first
// six over ACP, Qwen and Qoder over stream-json, Factory over droid's own protocol) and in what they call their tools, and not in what DSH
// needs of them, so one driver serves all nine: OAR starts the installed command, reads its protocol and resumes its sessions, and this
// reads OAR's records, which are the same for every runtime, as the steps the bridge replays.
//
// What they share, and where Claude, Codex and Pi differ:
//   * Nobody answers their requests. OAR answers a runtime's permission and terminal requests itself (they are not a reason to end the turn).
//   * No sandbox and no way to deny a tool that OAR's channel could verify, so the access mode `read-only` cannot be kept: a session in it is
//     refused instead of running with a write access the person asked it not to have. The other modes run as the harness runs.
//   * A message written while the harness works waits for the next turn (`steering: false`): a steer that misses the turn runs as the
//     harness's own turn, which DSH would not wait for.
//   * No DSH-created background tasks, subagents or goals. OAR's native child reports still pass through the shared
//     team observer; OpenCode 2.3+ explicitly marks its children as background. Antigravity observes its local store
//     (`antigravity-activity.mjs`) to report background commands (with log tail; one is stopped by its process, `antigravity-commands.mjs`) and subagents.
//     Task reports without that flag do not establish independent background execution.

const text = (value) => (typeof value === 'string' ? value : '');

/**
 * What each harness is: its OAR runtime, the variable that names its executable, and what to do when it is not signed in.
 * `endsCommands`: OAR runs its commands and has to end those of a stopped turn, which the harness itself leaves running.
 * `stopsTerminalTasks`: a background command of its is a terminal of OAR's, which is where one is stopped (it has no request for it).
 * `openBackgroundCalls`: it leaves the call of a command open that runs in the background, although it goes on itself (Kimi 2.9.1).
 * `streamsInput`: it sends a call's input while the model still writes it, and says when it is whole (CodeBuddy 2.192.0).
 * `stopRestMs`: how long after a stop it still drops what it is sent (CodeBuddy 2.192.0 answers a prompt within 500 ms of a cancel as cancelled).
 */
export const UNIVERSAL_HARNESSES = Object.freeze([
  { id: 'grok', name: 'Grok', runtime: grokRuntime, binaryEnv: 'OAR_GROK_BIN', login: 'Run `grok login` in a terminal.', endsCommands: true, stopsTerminalTasks: true },
  { id: 'kimi', name: 'Kimi', runtime: kimiRuntime, binaryEnv: 'OAR_KIMI_BIN', login: 'Run `kimi login` in a terminal.', openBackgroundCalls: true },
  { id: 'opencode', name: 'OpenCode', runtime: opencodeRuntime, binaryEnv: 'OAR_OPENCODE_BIN', login: 'Run `opencode auth login` in a terminal.' },
  { id: 'antigravity', name: 'Antigravity', runtime: withAntigravityActivity(antigravityRuntime), binaryEnv: 'OAR_ANTIGRAVITY_BIN', login: 'Run `agy` in a terminal and sign in.', listingCleanup: removeAntigravityListings, modelsMark: antigravityModelsMark },
  { id: 'codebuddy', name: 'CodeBuddy', runtime: codebuddyRuntime, binaryEnv: 'OAR_CODEBUDDY_BIN', login: 'Run `codebuddy` in a terminal and sign in.', endsCommands: true, streamsInput: true, stopRestMs: 700 },
  { id: 'devin', name: 'Devin', runtime: devinRuntime, binaryEnv: 'OAR_DEVIN_BIN', login: 'Run `devin auth login` in a terminal.' },
  { id: 'factory', name: 'Factory', runtime: factoryRuntime, binaryEnv: 'OAR_FACTORY_BIN', login: 'Run `droid` in a terminal and sign in.' },
  { id: 'qwen', name: 'Qwen', runtime: qwenRuntime, binaryEnv: 'OAR_QWEN_BIN', login: 'Run `qwen` in a terminal and sign in.' },
  { id: 'qoder', name: 'Qoder', runtime: qoderRuntime, binaryEnv: 'OAR_QODER_BIN', login: 'Run `qodercli login` in a terminal.' },
]);

/** The ACP tool call's own category (`execute`, `read`, `edit`...), which the opening frame carries beside the title. */
const acpKindOf = (record) => text(record?.body?.native?.update?.kind);

/** Whether the input a call starts with is all of it. ACP agents often open a call with the arguments still to come (`{cwd}` only, nothing). */
function complete(kind, raw, classified) {
  switch (kind) {
    case 'run_command': return Boolean(classified.command || text(raw.command) || text(raw.cmd) || text(raw.CommandLine));
    case 'read_file': case 'edit_file': return Boolean(classified.paths?.length || canonicalInput({ kind, tool: '', raw }).path);
    case 'search': return Boolean(canonicalInput({ kind, tool: '', raw }).pattern);
    case 'web': return Boolean(canonicalInput({ kind, tool: '', raw }).query);
    case 'fetch': return Boolean(canonicalInput({ kind, tool: '', raw }).url);
    case 'mcp': return true;
    default: return Object.keys(raw).length > 0;
  }
}

/**
 * OAR's records of any of these harnesses as steps. A step ends with the result of the call that closes it (no message boundary is
 * reported), and every call is named for what it does, not for what the vendor calls it (universal-tools.mjs).
 */
export class UniversalNormalizer extends OarNormalizer {
  #calls = new Map();      // callId -> { tool, kind }
  #terminals = new Map();  // terminal id -> what the harness read of it: { output, exitStatus }
  #reads = new Map();      // request id -> terminal id
  #inputs = new Map();     // callId -> the input so far, of a call whose input is still being written (`streamsInput`)

  constructor({ id, name, login, classify = classifyTool, openBackgroundCalls = false, streamsInput = false }) {
    super({ name, login });
    this.id = id;
    this.classify = classify;
    this.openBackgroundCalls = openBackgroundCalls;
    this.streamsInput = streamsInput;
  }

  autoAnswered() { return true; }

  #classified(tool, input) {
    try { return this.classify(this.id, tool, input === undefined ? undefined : typeof input === 'string' ? input : JSON.stringify(input)) ?? {}; }
    catch { return {}; }
  }

  started(event, record) {
    const tool = text(event.tool) || 'unknown';
    const classified = this.#classified(tool, event.input);
    const kind = kindOf(classified.kind, tool, acpKindOf(record));
    this.#calls.set(event.callId, { tool, kind });
    const name = mirrorName(this.id, kind);
    if (event.input === undefined) return { name };
    const raw = parseInput(event.input);
    return complete(kind, raw, classified) ? { name, input: canonicalInput({ kind, tool, raw, classified }) } : { name };
  }

  inputOf(event) {
    const { tool, kind } = this.#calls.get(event.callId) ?? { tool: 'unknown', kind: 'other' };
    return canonicalInput({ kind, tool, raw: parseInput(event.input), classified: this.#classified(tool, event.input) });
  }

  feed(record) {
    if (record.kind === 'request' && record.body?.type === 'terminal/output') this.#reads.set(record.id, record.body.native?.terminalId);
    if (record.kind === 'response' && this.#reads.has(record.requestId)) {
      const { output, exitStatus } = record.body?.native ?? {};
      this.#terminals.set(this.#reads.get(record.requestId), { output: text(output).slice(0, MAX_OUTPUT + 1), exitStatus });
      this.#reads.delete(record.requestId);
    }
    if (record.kind !== 'frame') return super.feed(record);
    const update = record.body?.native?.update ?? {};
    const events = record.body?.events ?? [];
    if (this.streamsInput && update.toolCallId) return super.feed(this.#withWholeInput(record, update, events));
    if (this.openBackgroundCalls) return super.feed({ ...record, body: { ...record.body, events: this.#withYieldedCalls(update, events) } });
    return super.feed(record);
  }

  /**
   * A command of Kimi's is in the background once it runs, when the call asks for that, and otherwise (it reached its time limit there) when
   * Kimi writes on without its end. What agy's store tells of its commands is told here: the call is over, the command is not.
   */
  #withYieldedCalls(update, events) {
    const input = events.find((event) => event.kind === 'tool_call_input');
    const called = this.#calls.get(update.toolCallId);
    if (called && input) called.background = parseInput(input.input).run_in_background === true;
    const terminal = update.content?.find?.((part) => part.type === 'terminal');
    if (called && terminal) called.terminalId = terminal.terminalId;
    const wentOn = events.some((event) => ['text_delta', 'reasoning', 'turn_ended'].includes(event.kind));
    const yielded = [...this.#calls].filter(([, call]) => call.terminalId && (call.background || wentOn))
      .map(([toolCallId, call]) => ({ kind: 'task_started', taskId: call.terminalId, taskType: 'shell', background: true, toolCallId }));
    return [...yielded, ...events];
  }

  /** A call is shown once, with the input it has then: the parts of an input are kept until the harness says it is whole, or goes on with the call. */
  #withWholeInput(record, update, events) {
    const callId = update.toolCallId;
    const rest = [];
    for (const event of events) {
      if (event.kind === 'tool_call_input') this.#inputs.set(callId, event.input);
      else if (event.kind === 'tool_call_started') rest.push({ ...event, input: undefined });
      else rest.push(event);
    }
    const whole = update._meta?.['codebuddy.ai/toolArgumentsComplete'] === true || update.rawInput === undefined;
    if (whole && this.#inputs.has(callId)) {
      rest.unshift({ kind: 'tool_call_input', callId, input: this.#inputs.get(callId) });
      this.#inputs.delete(callId);
    }
    return { ...record, body: { ...record.body, events: rest } };
  }

  reopen() {
    super.reopen();
    this.#terminals.clear();
  }

  /**
   * agy and Kimi go on as soon as a command runs in the background, and end its call only when the process does: never, for a server.
   * The call is over once they have gone on; what the command prints and how it ends is the background job's.
   */
  backgroundResult(event, call) {
    if (event.taskType !== 'shell' || event.background !== true) return undefined;
    this.#calls.delete(event.toolCallId);
    return { output: call.output ?? '', isError: false, data: { background: true, processId: event.taskId } };
  }

  /** An ACP agent may give a command's result as the terminal it ran in (Kimi): that is what the terminal printed, which the agent has read by then. */
  resultOf(event, call, record) {
    this.#calls.delete(event.callId);
    let exitCode = event.exitCode;
    const content = event.content?.map((part) => {
      if (part.value?.type !== 'terminal') return part;
      const terminal = this.#terminals.get(part.value.terminalId);
      this.#terminals.delete(part.value.terminalId);
      exitCode ??= terminal?.exitStatus?.exitCode;
      return { type: 'text', text: terminal?.output ?? '' };
    });
    return super.resultOf({ ...event, content, exitCode }, call, record);
  }
}

/** Neither a sandbox nor a verified tool denial is reachable through OAR for these harnesses, so a read-only session cannot be kept read-only. */
export const universalSession = ({ name, cancellableOpening, endsCommands, stopsTerminalTasks }) => ({ permission, signal }) => {
  if (permission === 'read-only') throw harnessError(`${name} cannot be kept read-only. Choose another access mode to use it.`, 'HARNESS_UNSUPPORTED');
  return { ...(cancellableOpening && signal ? { openSignal: signal } : {}), ...(endsCommands ? { endTurnProcessesOnAbort: true } : {}),
    ...(stopsTerminalTasks ? { stopTerminalTasks: true } : {}) };
};

export function createUniversalProvider({ id, name, runtime, binaryEnv, login, listingCleanup, modelsMark, endsCommands, stopsTerminalTasks, openBackgroundCalls, streamsInput, stopRestMs }) {
  return createOarProvider({
    id, name, runtime, binaryEnv, login, listingInFolder: true, listingCleanup, modelsMark, stopRestMs,
    tools: toolSpecs(id), fallbackTool: fallbackSpecOf(id),
    normalizer: (options) => new UniversalNormalizer({ id, openBackgroundCalls, streamsInput, ...options }),
    fallbackModels: [{ id: 'default', displayName: 'Default' }],
    // Another harness's identity must not leak into the child.
    scrub: { patterns: [/^(ORCA_|HERDR_)/] },
    session: universalSession({ name, cancellableOpening: id === 'antigravity', endsCommands, stopsTerminalTasks }),
    steering: false,
    backgroundTasks: false,
    // On as soon as it is found, like every harness (owner, 2026-11-24: 「安装嘟嘟插件启动后检测到的全都自动启用」; it was off until switched on from 2026-11-19).
    // One that is not on this computer is still folded away in Settings > Providers (owner's pick C of 2026-11-19).
    folds: true,
  });
}

export const universalProviders = UNIVERSAL_HARNESSES.map(createUniversalProvider);
