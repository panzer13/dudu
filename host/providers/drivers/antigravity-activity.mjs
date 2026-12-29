import { open, readdir, readFile } from 'node:fs/promises';
import { DatabaseSync } from 'node:sqlite';
import path, { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  antigravityDataRoot, cleanAntigravityToolOutput, isAntigravityConversationId,
} from '../native/antigravity-store.mjs';
import { mergedEnvironment } from '../native/environment.mjs';
import { allOf, fieldsOf, messageOf, numberOf, stringOf } from '../native/protobuf.mjs';
import { clip, oneLine } from '../native/text.mjs';
import { stopAntigravityCommand } from './antigravity-commands.mjs';

// Antigravity (`agy`) reports neither background shell tasks nor subagent lifecycles over ACP yet.
// Like `antigravity-store.mjs`, this reads the local store that `agy` writes under `<GEMINI_HOME|~/.gemini>/antigravity-cli/`:
//   * Background commands: `conversations/<sessionId>.db` table `steps` where `task_details IS NOT NULL`,
//     with live incremental output in `brain/<sessionId>/.system_generated/tasks/task-<idx>.log`.
//   * Subagents: `brain/<parentId>/.system_generated/subagents/<childId>.json`, `conversation_summaries.db`,
//     `brain/<parentId>/.system_generated/messages/*.json`, and child transcripts in `conversations/<childId>.db`
//     (steps + `gen_metadata` token usage).
// Every read degrades safely: missing, locked or unrecognized vendor files produce no events and never interrupt a turn.

const DEFAULT_POLL_MS = 750;
const MAX_OUTPUT_BYTES = 256 * 1024;
const MAX_SUMMARY_CHARS = 16 * 1024;
const SQLITE_TIMEOUT_MS = 500;

const STEP_ANSWER = 15;
const STEP_ERROR = 17;
const STEP_INTER_AGENT = 101;
const STEP_TOOL_RESULT = 132;

const STATUS_PENDING = 1;
const STATUS_RUNNING = 2;
const STATUS_DONE = 3;
const STATUS_INVALID = 4;
const STATUS_CLEARED = 5;
const STATUS_CANCELED = 6;
const STATUS_ERROR = 7;

const ACTIVE_SUMMARY_STATUSES = new Set(['CASCADE_RUN_STATUS_RUNNING', 'CASCADE_RUN_STATUS_BUSY']);
const KIND_OF_TOOL = Object.freeze({ search_web: 'search' });
const EXIT_CODE_RE = /^Command exited with code (\d+)\./m;
const SPAWN_ID_RE = /"conversationId"\s*:\s*"([A-Za-z0-9-]{8,64})"/;
const SYSTEM_ERROR_ID_RE = /with id "([A-Za-z0-9-]{8,64})" encountered an error/;

const text = (value) => (typeof value === 'string' ? value : '');

function parseJsonObject(value) {
  if (typeof value !== 'string' || !value) return {};
  try {
    const parsed = JSON.parse(value);
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : {};
  } catch { return {}; }
}

function isValidJson(value) {
  if (typeof value !== 'string' || !value) return false;
  try { JSON.parse(value); return true; } catch { return false; }
}

function extractExitCode(output) {
  const match = EXIT_CODE_RE.exec(output);
  if (!match) return undefined;
  const code = Number(match[1]);
  return Number.isSafeInteger(code) ? code : undefined;
}

function safeFileUriToPath(uri, dataRoot) {
  if (typeof uri !== 'string' || !uri.startsWith('file://')) return undefined;
  try {
    const decoded = fileURLToPath(uri);
    if (!decoded || decoded.includes('\0')) return undefined;
    if (dataRoot) {
      const resolvedRoot = path.resolve(dataRoot);
      const resolvedPath = path.resolve(decoded);
      const rootPrefix = resolvedRoot.endsWith(path.sep) ? resolvedRoot : `${resolvedRoot}${path.sep}`;
      if (resolvedPath !== resolvedRoot && !resolvedPath.startsWith(rootPrefix)) return undefined;
    }
    return decoded;
  } catch { return undefined; }
}

function trimUtf8Head(buffer) {
  let start = 0;
  while (start < buffer.length && (buffer[start] & 0xc0) === 0x80) start++;
  return buffer.subarray(start).toString('utf8');
}

function boundedBufferTail(buffer, total = buffer.length) {
  if (buffer.length <= MAX_OUTPUT_BYTES) return { text: buffer.toString('utf8'), total };
  return { text: trimUtf8Head(buffer.subarray(buffer.length - MAX_OUTPUT_BYTES)), total };
}

function openReadOnly(filePath) {
  return new DatabaseSync(filePath, { readOnly: true, timeout: SQLITE_TIMEOUT_MS });
}

function extractInterAgentPrompt(payload) {
  const f114 = messageOf(payload, 114);
  const fromMeta = stringOf(messageOf(messageOf(f114, 2), 10), 1).trim();
  if (fromMeta) return fromMeta;
  const fromBody = stringOf(messageOf(f114, 4), 4).trim();
  if (fromBody) return fromBody;
  const raw = stringOf(f114, 1);
  const marker = ' content=';
  const pos = raw.indexOf(marker);
  if (pos !== -1) return raw.slice(pos + marker.length).trim();
  return stringOf(messageOf(payload, 19), 2).trim();
}

function extractStepError(payload) {
  const inner = messageOf(messageOf(payload, 24), 3);
  return stringOf(inner, 1).trim() || stringOf(inner, 2).trim();
}

/** Read background command rows (`task_details IS NOT NULL`) from an Antigravity conversation database. */
export function readAntigravityBackgroundTasks(dbPath, { dataRoot } = {}) {
  let database;
  try { database = openReadOnly(dbPath); } catch { return []; }
  try {
    const rows = database.prepare(
      'select idx, step_type, status, error_details is not null as failed, task_details, step_payload from steps where task_details is not null order by idx',
    ).all();
    const tasks = [];
    for (const row of rows) {
      const td = fieldsOf(row.task_details);
      const payload = fieldsOf(row.step_payload);
      const run = messageOf(payload, 5);
      const call = messageOf(run, 4);
      const began = messageOf(run, 6); // when agy started it: seconds, nanoseconds
      const startedAt = (numberOf(began, 1) ?? 0) * 1000 + (numberOf(began, 2) ?? 0) / 1e6;
      const callId = stringOf(call, 1);
      const toolName = stringOf(call, 2) || 'run_command';
      const taskId = stringOf(td, 1) || `task-${row.idx}`;
      const logPath = safeFileUriToPath(stringOf(td, 2), dataRoot);
      const initialOutput = stringOf(td, 3);
      const command = stringOf(td, 4);
      const summary = stringOf(td, 7);
      const description = oneLine(summary || command || taskId);
      const output = cleanAntigravityToolOutput(stringOf(messageOf(messageOf(payload, 140), 2), 1));
      const exitCode = extractExitCode(output);

      const failedCode = exitCode !== undefined && exitCode > 0 ? `Command exited with code ${exitCode}` : undefined;
      let status = 'failed';
      let detail;
      if (row.status === STATUS_PENDING || row.status === STATUS_RUNNING) status = 'running';
      else if (row.status === STATUS_CLEARED || row.status === STATUS_CANCELED) status = 'stopped';
      else if (row.status === STATUS_DONE && row.failed !== 1 && !failedCode) status = 'completed';
      else detail = failedCode;

      tasks.push({ idx: row.idx, taskId, callId, toolName, command, startedAt, description, logPath, initialOutput, status, detail });
    }
    return tasks;
  } catch {
    return [];
  } finally {
    try { database.close(); } catch { /* ignore */ }
  }
}

/** Read bounded tail output for a background command from its task log file (or initial snapshot fallback). */
export async function readAntigravityTaskOutput({ logPath, initialOutput } = {}) {
  if (logPath) {
    let handle;
    try {
      handle = await open(logPath, 'r');
      const info = await handle.stat();
      if (info.size > 0) {
        const readLength = Math.min(info.size, MAX_OUTPUT_BYTES);
        const offset = info.size - readLength;
        const buffer = Buffer.allocUnsafe(readLength);
        const { bytesRead } = await handle.read(buffer, 0, readLength, offset);
        const slice = buffer.subarray(0, bytesRead);
        return { text: offset > 0 ? trimUtf8Head(slice) : slice.toString('utf8'), total: offset + bytesRead };
      }
    } catch { /* fall through to initialOutput */ } finally {
      await handle?.close().catch(() => {});
    }
  }
  if (typeof initialOutput === 'string' && initialOutput.length > 0) {
    const raw = Buffer.from(initialOutput, 'utf8');
    return boundedBufferTail(raw, raw.length);
  }
  return { text: '', total: 0 };
}

/** Read `invoke_subagent` spawn metadata from newly added parent tool-result steps. */
function readAntigravitySpawns(dbPath, afterIdx, spawns) {
  let database;
  try { database = openReadOnly(dbPath); } catch { return afterIdx; }
  let lastIdx = afterIdx;
  try {
    const rows = database.prepare('select idx, step_payload from steps where step_type = ? and idx > ? order by idx').all(STEP_TOOL_RESULT, afterIdx);
    for (const row of rows) {
      lastIdx = Math.max(lastIdx, row.idx);
      const payload = fieldsOf(row.step_payload);
      const call = messageOf(messageOf(payload, 5), 4);
      if (stringOf(call, 2) !== 'invoke_subagent') continue;
      const output = stringOf(messageOf(messageOf(payload, 140), 2), 1);
      const match = SPAWN_ID_RE.exec(output);
      if (!match || !isAntigravityConversationId(match[1])) continue;
      const args = parseJsonObject(stringOf(call, 3));
      spawns.set(match[1], {
        callId: stringOf(call, 1),
        role: text(args.Role).trim(),
        typeName: text(args.TypeName).trim(),
        prompt: text(args.Prompt).trim(),
      });
    }
  } catch { /* ignore */ } finally {
    try { database.close(); } catch { /* ignore */ }
  }
  return lastIdx;
}

/** Read subagent descriptor JSON files for a parent conversation. */
async function readAntigravitySubagentDescriptors(dataRoot, parentId) {
  const dir = join(dataRoot, 'brain', parentId, '.system_generated', 'subagents');
  const map = new Map();
  let entries;
  try { entries = await readdir(dir); } catch { return map; }
  for (const name of entries) {
    if (!name.endsWith('.json')) continue;
    try {
      const raw = JSON.parse(await readFile(join(dir, name), 'utf8'));
      const childId = text(raw?.conversationId);
      if (!isAntigravityConversationId(childId)) continue;
      map.set(childId, {
        childId,
        role: text(raw?.subagentDescriptor?.role).trim(),
        typeName: text(raw?.subagentDescriptor?.typeName).trim(),
        killed: raw?.state === 'SUBAGENT_STATE_KILLED',
      });
    } catch { /* ignore malformed descriptor */ }
  }
  return map;
}

/** Read subagent lifecycle summaries from `conversation_summaries.db`. */
function readAntigravitySubagentSummaries(dataRoot, parentId) {
  const map = new Map();
  const dbPath = join(dataRoot, 'conversation_summaries.db');
  let database;
  try { database = openReadOnly(dbPath); } catch { return map; }
  try {
    const rows = database.prepare(
      'select conversation_id, status, not_fully_idle, killed, step_count, agent_name, title from conversation_summaries where parent_conversation_id = ?',
    ).all(parentId);
    for (const row of rows) {
      const childId = text(row.conversation_id);
      if (!isAntigravityConversationId(childId)) continue;
      map.set(childId, {
        status: text(row.status),
        notFullyIdle: row.not_fully_idle === 1,
        killed: row.killed === 1,
        stepCount: Number.isFinite(row.step_count) ? row.step_count : 0,
        agentName: text(row.agent_name).trim(),
        title: text(row.title).trim(),
      });
    }
  } catch { /* ignore */ } finally {
    try { database.close(); } catch { /* ignore */ }
  }
  return map;
}

/** Read latest parent inbox replies and system errors per subagent from `.system_generated/messages/`. */
async function readAntigravityParentMessages(dataRoot, parentId) {
  const dir = join(dataRoot, 'brain', parentId, '.system_generated', 'messages');
  const replies = new Map();
  const errors = new Map();
  let entries;
  try { entries = await readdir(dir); } catch { return { replies, errors }; }
  const parsed = [];
  for (const name of entries) {
    if (!name.endsWith('.json')) continue;
    try {
      const msg = JSON.parse(await readFile(join(dir, name), 'utf8'));
      parsed.push({ name, timestamp: text(msg?.timestamp), sender: text(msg?.sender), content: text(msg?.content) });
    } catch { /* ignore */ }
  }
  parsed.sort((a, b) => (a.timestamp || a.name).localeCompare(b.timestamp || b.name));
  for (const msg of parsed) {
    if (isAntigravityConversationId(msg.sender)) {
      replies.set(msg.sender, { timestamp: msg.timestamp, content: msg.content });
    } else if (msg.sender === 'system' && msg.content) {
      const match = SYSTEM_ERROR_ID_RE.exec(msg.content);
      if (match && isAntigravityConversationId(match[1])) {
        errors.set(match[1], { timestamp: msg.timestamp, content: msg.content });
      }
    }
  }
  return { replies, errors };
}

function createChildCursor() {
  return {
    minOpenIdx: 0,
    emittedSteps: new Set(),
    stepProgress: new Map(), // idx -> { reasoning, text, calls: Set<string> }
    lastGenIdx: -1,
    usage: { uncachedInput: 0, cacheRead: 0, output: 0, reasoning: 0 },
    firstPrompt: '',
    lastAssistantText: '',
    lastError: '',
  };
}

/**
 * Incrementally read a child subagent database (`steps` and `gen_metadata`) using `cursor`.
 * When `emit` is false (initial baseline seed on resume), advances `cursor` and sums lifetime usage without emitting frames.
 */
export function readAntigravityChildDelta(childDbPath, cursor, { emit = true } = {}) {
  const frames = [];
  let usageChanged = false;
  let stepCount = 0;
  let hasRunningStep = false;
  let lastStep;
  let latestPrompt;
  let database;
  try { database = openReadOnly(childDbPath); } catch {
    return { frames, usageChanged, stepCount, hasRunningStep, lastStep, latestPrompt };
  }
  try {
    const countRow = database.prepare('select count(*) as n from steps').get();
    stepCount = Number(countRow?.n ?? 0);
    hasRunningStep = Boolean(database.prepare('select 1 from steps where status in (?, ?) limit 1').get(STATUS_PENDING, STATUS_RUNNING));
    lastStep = database.prepare('select idx, step_type, status, error_details is not null as failed, step_payload from steps order by idx desc limit 1').get();

    const rows = database.prepare(
      'select idx, step_type, status, error_details is not null as failed, step_payload from steps where idx >= ? order by idx',
    ).all(cursor.minOpenIdx);

    let lowestOpen = undefined;
    let maxSeenIdx = cursor.minOpenIdx - 1;
    for (const row of rows) {
      maxSeenIdx = Math.max(maxSeenIdx, row.idx);
      const settled = row.status >= STATUS_DONE;
      if (!settled && lowestOpen === undefined) lowestOpen = row.idx;
      if (cursor.emittedSteps.has(row.idx)) continue;

      const payload = fieldsOf(row.step_payload);
      if (row.step_type === STEP_INTER_AGENT) {
        if (!settled) continue;
        const prompt = extractInterAgentPrompt(payload);
        if (prompt) {
          if (!cursor.firstPrompt) cursor.firstPrompt = prompt;
          else if (emit) latestPrompt = prompt;
        }
        cursor.emittedSteps.add(row.idx);
      } else if (row.step_type === STEP_ANSWER) {
        const answer = messageOf(payload, 20);
        const reasoning = stringOf(answer, 3);
        const words = stringOf(answer, 1) || stringOf(answer, 8);
        const calls = allOf(answer, 7)
          .map((field) => fieldsOf(field.value))
          .map((call) => ({ id: stringOf(call, 1), name: stringOf(call, 2), arguments: stringOf(call, 3) }))
          .filter((call) => call.id && call.name);

        if (words) cursor.lastAssistantText = words;

        if (emit) {
          let prog = cursor.stepProgress.get(row.idx);
          if (!prog) {
            prog = { reasoning: '', text: '', calls: new Set() };
            cursor.stepProgress.set(row.idx, prog);
          }
          const deltaEvents = [];
          if (reasoning && reasoning.length > prog.reasoning.length && reasoning.startsWith(prog.reasoning)) {
            deltaEvents.push({ kind: 'reasoning', content: { kind: 'text', text: reasoning.slice(prog.reasoning.length) } });
            prog.reasoning = reasoning;
          }
          if (words && words.length > prog.text.length && words.startsWith(prog.text)) {
            deltaEvents.push({ kind: 'text_delta', text: words.slice(prog.text.length) });
            prog.text = words;
          }
          if (deltaEvents.length) frames.push({ events: deltaEvents });
          for (const call of calls) {
            if (prog.calls.has(call.id)) continue;
            if (!settled && !isValidJson(call.arguments)) continue;
            prog.calls.add(call.id);
            const acpKind = KIND_OF_TOOL[call.name];
            frames.push({
              events: [{ kind: 'tool_call_started', callId: call.id, tool: call.name, ...(call.arguments ? { input: call.arguments } : {}) }],
              ...(acpKind ? { native: { update: { kind: acpKind } } } : {}),
            });
          }
        }
        if (settled) {
          cursor.emittedSteps.add(row.idx);
          cursor.stepProgress.delete(row.idx);
        }
      } else if (row.step_type === STEP_TOOL_RESULT) {
        if (!settled) continue;
        if (emit) {
          const call = messageOf(messageOf(payload, 5), 4);
          const callId = stringOf(call, 1);
          if (callId) {
            const output = cleanAntigravityToolOutput(stringOf(messageOf(messageOf(payload, 140), 2), 1));
            const exitCode = extractExitCode(output);
            const failed = row.failed === 1 || row.status === STATUS_INVALID || row.status === STATUS_ERROR;
            frames.push({
              events: [{
                kind: 'tool_call_ended',
                callId,
                content: [{ type: 'text', text: output }],
                result: failed ? 'failed' : 'ok',
                ...(exitCode !== undefined ? { exitCode } : {}),
              }],
            });
          }
        }
        cursor.emittedSteps.add(row.idx);
      } else if (row.step_type === STEP_ERROR) {
        if (!settled) continue;
        const message = extractStepError(payload);
        if (message) cursor.lastError = message;
        cursor.emittedSteps.add(row.idx);
      } else if (settled) {
        cursor.emittedSteps.add(row.idx);
      }
    }

    const nextMin = lowestOpen !== undefined ? lowestOpen : maxSeenIdx + 1;
    if (nextMin > cursor.minOpenIdx) {
      for (const idx of cursor.emittedSteps) if (idx < nextMin) cursor.emittedSteps.delete(idx);
      for (const idx of cursor.stepProgress.keys()) if (idx < nextMin) cursor.stepProgress.delete(idx);
      cursor.minOpenIdx = nextMin;
    }

    try {
      const gmRows = database.prepare('select idx, data from gen_metadata where idx > ? order by idx').all(cursor.lastGenIdx);
      for (const row of gmRows) {
        cursor.lastGenIdx = Math.max(cursor.lastGenIdx, row.idx);
        const usage = messageOf(messageOf(fieldsOf(row.data), 1), 4);
        const uncachedInput = numberOf(usage, 2) ?? 0;
        const output = numberOf(usage, 3) ?? 0;
        const cacheRead = numberOf(usage, 5) ?? 0;
        const reasoning = numberOf(usage, 10) ?? 0;
        if (uncachedInput > 0 || output > 0 || cacheRead > 0 || reasoning > 0) {
          cursor.usage.uncachedInput += uncachedInput;
          cursor.usage.cacheRead += cacheRead;
          cursor.usage.output += output;
          cursor.usage.reasoning += reasoning;
          usageChanged = true;
        }
      }
    } catch { /* older or partial DBs without gen_metadata */ }
  } catch { /* ignore unreadable child DB */ } finally {
    try { database.close(); } catch { /* ignore */ }
  }

  return { frames, usageChanged, stepCount, hasRunningStep, lastStep, latestPrompt };
}

function classifySubagent({ descriptor, summaryRow, delta, reply, errorMsg, initial, ignoreErrorTs }) {
  if (descriptor?.killed || summaryRow?.killed) {
    return { status: 'stopped', summary: undefined, error: undefined, errorTs: undefined };
  }
  const summaryActive = Boolean(summaryRow && (ACTIVE_SUMMARY_STATUSES.has(summaryRow.status) || summaryRow.notFullyIdle));
  if (summaryActive || delta.hasRunningStep) {
    return { status: 'running', summary: undefined, error: undefined, errorTs: undefined };
  }
  // A freshly spawned subagent during a live turn may not have flushed step 0 yet.
  if (!initial && delta.stepCount === 0 && (summaryRow?.stepCount ?? 0) === 0 && !reply && !errorMsg) {
    return { status: 'running', summary: undefined, error: undefined, errorTs: undefined };
  }
  const freshError = errorMsg && errorMsg.timestamp !== ignoreErrorTs ? errorMsg : undefined;
  const lastStep = delta.lastStep;
  if (lastStep?.step_type === STEP_ERROR) {
    const err = extractStepError(fieldsOf(lastStep.step_payload)) || freshError?.content || 'Subagent encountered an error.';
    return { status: 'failed', summary: undefined, error: clip(err, MAX_SUMMARY_CHARS), errorTs: freshError?.timestamp };
  }
  if (lastStep && (lastStep.status === STATUS_CLEARED || lastStep.status === STATUS_CANCELED)) {
    return { status: 'stopped', summary: undefined, error: undefined, errorTs: undefined };
  }
  if (lastStep && (lastStep.status === STATUS_INVALID || lastStep.status === STATUS_ERROR || lastStep.failed === 1)) {
    return { status: 'failed', summary: undefined, error: clip(freshError?.content || 'Subagent failed.', MAX_SUMMARY_CHARS), errorTs: freshError?.timestamp };
  }
  if (freshError && (!reply || (freshError.timestamp || '') >= (reply.timestamp || ''))) {
    return { status: 'failed', summary: undefined, error: clip(freshError.content, MAX_SUMMARY_CHARS), errorTs: freshError.timestamp };
  }
  const summary = clip(reply?.content || '', MAX_SUMMARY_CHARS) || undefined;
  return { status: 'completed', summary, error: undefined, errorTs: undefined };
}

function usageEventOf(usage) {
  return {
    kind: 'usage',
    usage: {
      total: {
        input: usage.uncachedInput + usage.cacheRead,
        output: usage.output,
        cacheRead: usage.cacheRead,
        ...(usage.reasoning > 0 ? { reasoning: usage.reasoning } : {}),
      },
    },
  };
}

/**
 * Wrap OAR's Antigravity runtime so sessions observe Antigravity's on-disk background commands and subagents
 * and emit standard OAR task/child frames into `OarResident`, `jobs.mjs` and `teams.mjs`.
 */
export function withAntigravityActivity(baseRuntime, { pollMs = DEFAULT_POLL_MS, stopCommand = stopAntigravityCommand } = {}) {
  return {
    ...baseRuntime,
    async session(installation, options = {}) {
      const { observedSubagents, ...baseOptions } = options;
      const base = await baseRuntime.session(installation, baseOptions);
      const dataRoot = antigravityDataRoot(mergedEnvironment(baseOptions.env));
      const parentId = base.id;
      const validId = isAntigravityConversationId(parentId);
      const parentDbPath = validId ? join(dataRoot, 'conversations', `${parentId}.db`) : undefined;

      const observedIds = new Set(
        (Array.isArray(observedSubagents) ? observedSubagents : [])
          .map((item) => item?.childSessionId || item?.taskId)
          .filter((id) => typeof id === 'string' && id.length > 0),
      );

      const syntheticObservers = new Set();
      const knownTasks = new Map();     // taskId -> { taskId, callId, toolName, description, logPath, initialOutput, status, detail }
      const knownSubagents = new Map(); // childId -> { childId, label, typeName, callId, status, published, cursor }
      const spawns = new Map();         // childId -> { callId, role, typeName, prompt }
      let lastSpawnStepIdx = -1;

      let lastBaseSeq = base.records?.().at(-1)?.seq;
      let turnActive = false;
      let exited = false;
      let disposed = false;
      let pollTimer;
      let inFlight;
      let pendingSync = false;
      const turnEndHooks = new Set();

      const emitSynthetic = (sessionId, body) => {
        if (disposed || exited) return;
        const record = {
          kind: 'frame',
          sessionId,
          agentPath: [],
          ...(lastBaseSeq !== undefined ? { seq: lastBaseSeq } : {}),
          receivedAt: Date.now(),
          body,
        };
        for (const observer of [...syntheticObservers]) {
          try { observer(record); } catch { /* subscriber errors must not break observation */ }
        }
      };

      const hasActiveWork = () => {
        for (const task of knownTasks.values()) if (task.status === 'running') return true;
        for (const child of knownSubagents.values()) if (child.status === 'running') return true;
        return false;
      };

      const clearTimer = () => {
        if (pollTimer !== undefined) {
          clearTimeout(pollTimer);
          pollTimer = undefined;
        }
      };

      const schedulePoll = () => {
        if (disposed || exited || pollTimer !== undefined || !(turnActive || hasActiveWork())) return;
        pollTimer = setTimeout(() => {
          pollTimer = undefined;
          void sync().finally(() => { schedulePoll(); });
        }, pollMs);
        pollTimer.unref?.();
      };

      const isRootRecord = (record) => (record.sessionId === undefined || record.sessionId === parentId)
        && (record.agentPath?.length ?? 0) === 0;

      const unsubscribeBase = base.rawEvents((record) => {
        if (typeof record.seq === 'number') lastBaseSeq = record.seq;
        if (!isRootRecord(record)) return;
        if (record.kind === 'response' && record.body?.kind === 'exited') {
          exited = true;
          turnActive = false;
          clearTimer();
          return;
        }
        if (record.kind === 'frame') {
          for (const event of record.body?.events ?? []) {
            if (event.kind === 'turn_active' || event.kind === 'turn_started' || event.kind === 'text_delta' || event.kind === 'tool_call_started') {
              turnActive = true;
              schedulePoll();
            } else if (event.kind === 'turn_ended') {
              turnActive = false;
              for (const hook of turnEndHooks) hook();
            }
          }
        }
      });

      const emitTaskEnd = (task) => emitSynthetic(parentId, {
        type: 'antigravity/background-task',
        events: [{
          kind: 'task_ended',
          taskId: task.taskId,
          status: task.status,
          ...(task.detail ? (task.status === 'failed' ? { error: task.detail } : { summary: task.detail }) : {}),
        }],
      });

      const emitSubagentOpen = ({ childId, label, typeName, callId, prompt, alreadyPublished }) => {
        emitSynthetic(parentId, {
          type: 'antigravity/subagent',
          ...(prompt ? { native: { item: { prompt } } } : {}),
          events: [alreadyPublished
            ? { kind: 'task_updated', taskId: childId, status: 'running', background: true }
            : {
              kind: 'task_started',
              taskId: childId,
              childSessionId: childId,
              taskType: 'agent',
              nativeType: typeName,
              ...(callId ? { toolCallId: callId } : {}),
              description: label,
              background: true,
            }],
        });
      };

      const emitChildWork = (childId, delta, usage) => {
        for (const frame of delta.frames) {
          emitSynthetic(childId, { type: 'antigravity/subagent-step', ...(frame.native ? { native: frame.native } : {}), events: frame.events });
        }
        if (delta.usageChanged) {
          emitSynthetic(childId, { type: 'antigravity/subagent-usage', events: [usageEventOf(usage)] });
        }
      };

      const emitSubagentEnd = (childId, outcome, fallbackText) => {
        const summary = outcome.summary || clip(fallbackText, MAX_SUMMARY_CHARS) || undefined;
        emitSynthetic(parentId, {
          type: 'antigravity/subagent',
          events: [{
            kind: 'task_ended',
            taskId: childId,
            status: outcome.status,
            ...(summary ? { summary } : {}),
            ...(outcome.error ? { error: outcome.error } : {}),
          }],
        });
      };

      const syncOnce = async ({ initial = false } = {}) => {
        if (!validId || disposed || exited) return;

        // 1. Background shell commands (`steps WHERE task_details IS NOT NULL`)
        const tasks = readAntigravityBackgroundTasks(parentDbPath, { dataRoot });
        for (const task of tasks) {
          const prev = knownTasks.get(task.taskId);
          if (!prev) {
            if (initial) {
              // On resume, seed already-settled commands without replaying them; leave still-running ones unseeded so they emit once subscribers attach.
              if (task.status !== 'running') knownTasks.set(task.taskId, { ...task });
              continue;
            }
            knownTasks.set(task.taskId, { ...task });
            emitSynthetic(parentId, {
              type: 'antigravity/background-task',
              events: [{
                kind: 'task_started',
                taskId: task.taskId,
                taskType: 'shell',
                nativeType: task.toolName,
                ...(task.callId ? { toolCallId: task.callId } : {}),
                description: task.description,
                background: true,
              }],
            });
            if (task.status !== 'running') emitTaskEnd(task);
            continue;
          }
          prev.logPath = task.logPath || prev.logPath;
          prev.initialOutput = task.initialOutput || prev.initialOutput;
          prev.description = task.description || prev.description;
          if (prev.status === task.status || prev.stopped && prev.status !== 'running') continue;
          const wasRunning = prev.status === 'running';
          // A command that was stopped from here ends with whatever its signal left behind; it did not fail.
          prev.status = prev.stopped && task.status !== 'running' ? 'stopped' : task.status;
          prev.detail = prev.stopped ? undefined : task.detail;
          if (wasRunning && task.status !== 'running') emitTaskEnd(prev);
          else if (!wasRunning && task.status === 'running') {
            emitSynthetic(parentId, {
              type: 'antigravity/background-task',
              events: [{ kind: 'task_updated', taskId: task.taskId, status: 'running', background: true }],
            });
          }
        }

        // 2. Subagents (`subagents/*.json` + `conversation_summaries.db` + `messages/*.json` + child DB)
        lastSpawnStepIdx = readAntigravitySpawns(parentDbPath, lastSpawnStepIdx, spawns);
        const [descriptors, summaries, messages] = await Promise.all([
          readAntigravitySubagentDescriptors(dataRoot, parentId),
          Promise.resolve(readAntigravitySubagentSummaries(dataRoot, parentId)),
          readAntigravityParentMessages(dataRoot, parentId),
        ]);
        const childIds = new Set([...descriptors.keys(), ...summaries.keys(), ...knownSubagents.keys()]);
        for (const childId of childIds) {
          const descriptor = descriptors.get(childId);
          const summaryRow = summaries.get(childId);
          const spawn = spawns.get(childId);
          const reply = messages.replies.get(childId);
          const errorMsg = messages.errors.get(childId);
          const childDbPath = join(dataRoot, 'conversations', `${childId}.db`);

          let entry = knownSubagents.get(childId);
          const label = descriptor?.role || spawn?.role || descriptor?.typeName || spawn?.typeName || summaryRow?.agentName || summaryRow?.title || childId;
          const typeName = descriptor?.typeName || spawn?.typeName || summaryRow?.agentName || 'subagent';
          const callId = spawn?.callId;

          if (!entry) {
            const cursor = createChildCursor();
            const probe = readAntigravityChildDelta(childDbPath, cursor, { emit: !initial });
            const outcome = classifySubagent({ descriptor, summaryRow, delta: probe, reply, errorMsg, initial });
            if (initial) {
              // On resume, seed settled subagents (keeping lifetime usage baseline) without emitting; leave still-running ones for after subscribe.
              if (outcome.status !== 'running') {
                knownSubagents.set(childId, {
                  childId, label, typeName, callId, status: outcome.status,
                  published: observedIds.has(childId), cursor,
                  lastErrorMsgTs: outcome.errorTs ?? errorMsg?.timestamp,
                  lastSummaryStepCount: summaryRow?.stepCount,
                  lastSummaryKilled: Boolean(summaryRow?.killed),
                  lastDescriptorKilled: Boolean(descriptor?.killed),
                });
              }
              continue;
            }
            const alreadyPublished = observedIds.has(childId);
            entry = {
              childId, label, typeName, callId, status: outcome.status, published: true, cursor,
              lastErrorMsgTs: outcome.errorTs,
              lastSummaryStepCount: summaryRow?.stepCount,
              lastSummaryKilled: Boolean(summaryRow?.killed),
              lastDescriptorKilled: Boolean(descriptor?.killed),
            };
            knownSubagents.set(childId, entry);
            emitSubagentOpen({ childId, label, typeName, callId, prompt: cursor.firstPrompt || spawn?.prompt || '', alreadyPublished });
            emitChildWork(childId, probe, cursor.usage);
            if (outcome.status !== 'running') emitSubagentEnd(childId, outcome, cursor.lastAssistantText);
            continue;
          }

          // Fast-path skip for untouched settled children when conversation_summaries.db confirms no new steps or status changes.
          const summaryUnchanged = Boolean(summaryRow)
            && !ACTIVE_SUMMARY_STATUSES.has(summaryRow.status)
            && !summaryRow.notFullyIdle
            && summaryRow.stepCount === entry.lastSummaryStepCount
            && Boolean(summaryRow.killed) === entry.lastSummaryKilled
            && Boolean(descriptor?.killed) === entry.lastDescriptorKilled;
          if (entry.status !== 'running' && summaryUnchanged) continue;

          // Existing tracked subagent
          const prevStatus = entry.status;
          if (prevStatus !== 'running') entry.cursor.lastAssistantText = '';
          const delta = readAntigravityChildDelta(childDbPath, entry.cursor, { emit: true });
          const outcome = classifySubagent({
            descriptor, summaryRow, delta, reply, errorMsg, initial: false, ignoreErrorTs: entry.lastErrorMsgTs,
          });
          const hadNewWork = delta.frames.length > 0 || delta.usageChanged || Boolean(delta.latestPrompt);
          entry.status = outcome.status;
          entry.lastSummaryStepCount = summaryRow?.stepCount;
          entry.lastSummaryKilled = Boolean(summaryRow?.killed);
          entry.lastDescriptorKilled = Boolean(descriptor?.killed);
          if (outcome.errorTs) entry.lastErrorMsgTs = outcome.errorTs;

          // Revived subagent (either still running or completed a fast follow-up between polls)
          if (prevStatus !== 'running' && (outcome.status === 'running' || hadNewWork)) {
            const alreadyPublished = entry.published;
            entry.published = true;
            emitSubagentOpen({
              childId, label, typeName, callId,
              prompt: delta.latestPrompt || entry.cursor.firstPrompt || spawn?.prompt || '',
              alreadyPublished,
            });
          }

          if (entry.published) emitChildWork(childId, delta, entry.cursor.usage);
          if ((prevStatus === 'running' || hadNewWork) && outcome.status !== 'running' && entry.published) {
            emitSubagentEnd(childId, outcome, entry.cursor.lastAssistantText);
          }
        }
      };

      const sync = (opts = {}) => {
        if (inFlight) {
          pendingSync = true;
          return inFlight.then(() => {
            if (!pendingSync || disposed || exited) return;
            pendingSync = false;
            return sync(opts);
          });
        }
        inFlight = syncOnce(opts).catch(() => {}).finally(() => { inFlight = undefined; });
        return inFlight;
      };

      if (baseOptions.resume) await sync({ initial: true });

      const runSubmit = async (send, accepted) => {
        let endedDuringCall = false;
        const onEnded = () => { endedDuringCall = true; };
        turnEndHooks.add(onEnded);
        try {
          const result = await send();
          if (accepted(result) && !endedDuringCall && !exited && !disposed) {
            turnActive = true;
            schedulePoll();
          }
          return result;
        } finally {
          turnEndHooks.delete(onEnded);
        }
      };

      const overrides = {
        rawEvents(observer, cursor) {
          syntheticObservers.add(observer);
          const off = base.rawEvents(observer, cursor);
          return () => {
            syntheticObservers.delete(observer);
            off();
          };
        },
        prompt: (input, inputOptions) => runSubmit(() => base.prompt(input, inputOptions), (result) => result?.kind === 'accepted'),
        ...(typeof base.deliver === 'function'
          ? { deliver: (input, inputOptions) => runSubmit(() => base.deliver(input, inputOptions), (result) => result?.landed !== 'rejected') }
          : {}),
        async backgroundTasks() {
          await sync();
          schedulePoll();
          return [
            ...[...knownTasks.values()].map((task) => ({
              taskId: task.taskId,
              taskType: 'shell',
              nativeType: task.toolName,
              status: task.status,
              description: task.description,
              ...(task.callId ? { toolCallId: task.callId } : {}),
              background: true,
            })),
            ...[...knownSubagents.values()].filter((child) => child.published).map((child) => ({
              taskId: child.childId,
              childSessionId: child.childId,
              taskType: 'agent',
              nativeType: child.typeName,
              status: child.status,
              description: child.label,
              ...(child.callId ? { toolCallId: child.callId } : {}),
              background: true,
            })),
          ];
        },
        async taskOutput(taskId) {
          const task = knownTasks.get(taskId);
          return task ? readAntigravityTaskOutput(task) : { text: '', total: 0 };
        },
        // Only where processes have groups, which is how a command's is found.
        ...(typeof base.processId === 'function' && process.platform !== 'win32' ? {
          async stopTask(taskId) {
            const task = knownTasks.get(taskId);
            if (task?.status !== 'running') return { kind: 'rejected', reason: 'This is not a background command that is running.' };
            const root = base.processId();
            if (root === undefined) return { kind: 'rejected', reason: 'Antigravity is not running.' };
            task.stopped = true; // before it ends: a poll can read the end first
            const answer = await stopCommand({ root, command: task.command, startedAt: task.startedAt });
            if (answer.kind === 'accepted') await sync();
            else task.stopped = false;
            return answer;
          },
        } : {}),
        async dispose() {
          disposed = true;
          turnActive = false;
          clearTimer();
          try { await base.dispose(); } finally {
            unsubscribeBase();
            syntheticObservers.clear();
          }
        },
      };

      return Object.assign(Object.create(base), overrides);
    },
  };
}
