import { readFile, readdir } from 'node:fs/promises';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { harnessError } from '../harness-bridge.mjs';
import { OarNormalizer, createOarProvider } from '../oar.mjs';
import { claudeRuntime, recoverOwnedProcess } from '../oar-runtimes.mjs';
import { readClaudeQuota } from '../quota/claude.mjs';
import { CLAUDE_TOOLS, fallbackSpec } from './claude-tools.mjs';
import { versionAtLeast } from './pi.mjs';
import { createClaudeChildUsageReader } from '../native/claude-child-usage.mjs';

// Claude Code through OAR. The `claude` installed on this computer, with this user's login, settings, skills and MCP
// servers, does the work, and its sessions are ordinary ones that `claude --resume` lists.

/**
 * The entrypoint a session records. OAR starts Claude in print mode, which records `sdk-cli`, and a session with that
 * entrypoint is left out of the terminal's `claude --resume` list. Any other name keeps it there.
 */
export const ENTRYPOINT = 'dudu';

/** Tools that run commands or change files: what a read-only session may not use. */
export const WRITING_TOOLS = ['Bash', 'BashOutput', 'KillShell', 'Edit', 'MultiEdit', 'Write', 'NotebookEdit'];

/**
 * Claude's own question tool, kept from the sessions whose question nobody could answer: a read-only one (`dontAsk` denies it) and one of a Claude
 * older than OAR can answer. They ask with the host's ask_user_question (question-tools.mjs), which puts the question on the same card.
 */
const UNANSWERABLE_TOOLS = ['AskUserQuestion'];
/** The first Claude Code whose questions OAR answers (`claudeUserQuestionRefusal`). */
export const ASKS_SINCE = '2.1.274';

export class ClaudeNormalizer extends OarNormalizer {
  constructor({ asks = false, ...options }) {
    super(options);
    this.asks = asks;
  }

  /** OAR declines what an MCP server asks and, in a session that can ask, any permission; the question itself is the host's (oar-resident.mjs). */
  autoAnswered(record) {
    return record.body?.type === 'elicitation' || this.asks && record.body?.type === 'can_use_tool';
  }

  /** Claude streams each assistant message between `message_start` and `message_stop`. */
  isMessageEnd(record) {
    return record.body?.type === 'stream_event' && record.body.native?.event?.type === 'message_stop';
  }
}

/** Claude Code has no session lock; two processes would both append to the transcript. Its live registry tells. */
export async function openElsewhere(sessionId, { directory = join(homedir(), '.claude', 'sessions'), alive = (pid) => { try { process.kill(pid, 0); return true; } catch (error) { return error.code === 'EPERM'; } } } = {}) {
  let names;
  try { names = await readdir(directory); } catch { return undefined; }
  for (const name of names.filter((item) => item.endsWith('.json'))) {
    try {
      const entry = JSON.parse(await readFile(join(directory, name), 'utf8'));
      if (entry.sessionId === sessionId && Number.isInteger(entry.pid) && alive(entry.pid)) return entry;
    } catch { /* a registry file being written or removed */ }
  }
  return undefined;
}

const FALLBACK_MODELS = ['default', 'opus', 'sonnet', 'haiku'].map((id) => ({
  id, displayName: id === 'default' ? 'Default' : id[0].toUpperCase() + id.slice(1), effortLevels: ['low', 'medium', 'high', 'xhigh', 'max'],
}));

export function createClaudeProvider({ runtime = claudeRuntime, registry } = {}) {
  return createOarProvider({
    id: 'claude', name: 'Claude', runtime, binaryEnv: 'OAR_CLAUDE_BIN',
    tools: CLAUDE_TOOLS, fallbackTool: fallbackSpec,
    login: 'Run `claude` in a terminal and sign in.',
    normalizer: (options) => new ClaudeNormalizer(options),
    childUsage: createClaudeChildUsageReader,
    fallbackModels: FALLBACK_MODELS,
    // The child must not believe it runs inside another harness. OAR already drops Claude's own markers.
    scrub: { patterns: [/^(ORCA_|HERDR_)/] },
    // How much of the account's plan is left (the quota panel asks only the providers that are found and enabled, and only when a person asks).
    quota: readClaudeQuota,
    // Use native permission evaluation; an explicit read-only envelope also removes writing tools.
    asksNatively: ({ version, permission }) => permission !== 'read-only' && versionAtLeast(/\d+\.\d+\.\d+/.exec(version)?.[0], ASKS_SINCE),
    session: ({ permission, signal, asks }) => ({
      ...(signal ? { openSignal: signal } : {}),
      // Claude leaves its task list out of print mode unless it is asked for (claude-todos.mjs shows it).
      env: { CLAUDE_CODE_ENTRYPOINT: ENTRYPOINT, CLAUDE_CODE_ENABLE_TODO_TOOLS: '1' },
      permissionMode: permission === 'danger-full-access' ? 'bypassPermissions' : permission === 'read-only' ? 'dontAsk' : permission === 'auto' ? 'auto' : 'inherit',
      disallowedTools: [...(permission === 'read-only' ? WRITING_TOOLS : []), ...(asks ? [] : UNANSWERABLE_TOOLS)],
      ...(asks ? { userQuestions: 'host' } : {}),
    }),
    // Claude takes a message written during its turn into a queue: it answers it with a turn of its own after this one.
    queuesSteer: true,
    before: async ({ resume }) => {
      if (!resume) return;
      try { await recoverOwnedProcess(`claude:${resume}`); }
      catch (error) {
        console.warn('[dudu] Claude process recovery failed', error.code ?? error.message);
        throw harnessError('busy', 'HARNESS_BUSY');
      }
      const other = await openElsewhere(resume, registry);
      if (other) throw harnessError(`This Claude Code session is open in another process (pid ${other.pid}). Close it there first.`, 'HARNESS_BUSY');
    },
  });
}

export const claudeProvider = createClaudeProvider();
