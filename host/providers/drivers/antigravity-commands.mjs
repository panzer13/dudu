import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { setTimeout as sleep } from 'node:timers/promises';
import { descendantsOf, observeProcessTableWithin, signalEntries } from '../oar-runtimes.mjs';

// Antigravity's ACP channel cancels a whole turn and nothing smaller (agy 1.6.4), so one background command is ended by its process.
// agy starts every command as the leader of a process group of its own, right below its worker, and does not say which process it is.
// It is told from the others by when it started and what it runs. When that leaves more than one, nothing is ended.

const run = promisify(execFile);
const READ_BUDGET_MS = 5_000;
const ENDS_WITHIN_MS = 2_000;
// `ps` gives the start of a process to the second, and agy notes the command just before it starts it.
const STARTS_BEFORE_MS = 2_000;
const STARTS_AFTER_MS = 5_000;

const wordsOf = (line) => new Set(line.split(/[\s'"=;&|()]+/u).filter(Boolean));

/** What `ps` says of processes: `pid -> { startedAt, args }`. */
export function parseProcessDetails(output) {
  const details = new Map();
  for (const line of output.split('\n')) {
    const match = /^\s*(\d+)\s+(\w{3}\s+\w{3}\s+\d+\s+[\d:]{8}\s+\d{4})\s+(.*)$/u.exec(line);
    if (match) details.set(Number(match[1]), { startedAt: Date.parse(match[2]), args: match[3] });
  }
  return details;
}

/** The processes that lead a group of their own right below `root` or its workers (which share the group of `root`). */
export function commandLeaders(table, root) {
  const group = table.get(root)?.pgid;
  if (!group) return [];
  return descendantsOf(table, root).filter((entry) => entry.pgid === entry.pid && entry.pgid !== group && table.get(entry.ppid)?.pgid === group);
}

/** The one leader that runs `command`, started at `startedAt`; undefined when none or more than one could be it. */
export function leaderOf({ leaders, details, command, startedAt }) {
  const near = leaders.filter((entry) => {
    const at = details.get(entry.pid)?.startedAt;
    return at >= startedAt - STARTS_BEFORE_MS && at <= startedAt + STARTS_AFTER_MS;
  });
  if (near.length < 2) return near[0];
  // A shell replaces itself with the last thing it runs, so what is left of the command line are some of its words.
  const wanted = wordsOf(command);
  const ranked = near.map((entry) => {
    const words = [...wordsOf(details.get(entry.pid).args)];
    return { entry, share: words.filter((word) => wanted.has(word)).length / Math.max(1, words.length) };
  }).sort((a, b) => b.share - a.share);
  return ranked[0].share > ranked[1].share ? ranked[0].entry : undefined;
}

const treeOf = (table, leader) => [leader, ...descendantsOf(table, leader.pid)];

/** End the process of one background command of the `agy` that runs as `root`, with everything it started. */
export async function stopAntigravityCommand({ root, command, startedAt }) {
  const before = await observeProcessTableWithin(READ_BUDGET_MS);
  if (!before.ok) return { kind: 'rejected', reason: `The process table could not be read (${before.reason}).` };
  const leaders = commandLeaders(before.table, root);
  let details = new Map();
  if (leaders.length) {
    try {
      const { stdout } = await run('ps', ['-ww', '-o', 'pid=,lstart=,args=', '-p', leaders.map((entry) => entry.pid).join(',')], {
        env: { ...process.env, LC_ALL: 'C' }, timeout: READ_BUDGET_MS,
      });
      details = parseProcessDetails(stdout);
    } catch { /* a process ended in between, or this `ps` has no start time: nothing is found below */ }
  }
  const leader = leaderOf({ leaders, details, command, startedAt });
  if (!leader) return { kind: 'rejected', reason: 'The process of this command could not be told from the others.' };

  const entries = treeOf(before.table, leader);
  const sent = signalEntries(entries, before.table, undefined, 'SIGTERM');
  if (!sent.signalled) return { kind: 'rejected', reason: 'The command could not be signalled.' };
  await sleep(ENDS_WITHIN_MS);
  const after = await observeProcessTableWithin(READ_BUDGET_MS);
  // Only what is still the same process is signalled again (`signalEntries` compares when each one started).
  if (after.ok) signalEntries(entries.flatMap((entry) => [entry, ...(after.table.get(entry.pid)?.start === entry.start ? descendantsOf(after.table, entry.pid) : [])]), after.table);
  return { kind: 'accepted' };
}
