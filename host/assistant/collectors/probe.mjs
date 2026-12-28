// The pre-check command of a collector or a scheduled task (owner, 2026-12-23, after Hermes Agent's wake gate and monitor, cron/monitor.py): before a scheduled run the plugin runs
// this command, with no model, and hashes its exact output. The output is the same as when the collector last collected: the collection is skipped, and no
// model is asked. It changed, it is the first time, or the command failed: the collection runs, and a change is shown to the
// model. The hash is kept only once a collection succeeded, so a collection that failed is tried again whatever the command says.
//
//   parseProbe(text)                      -> { argv: [program, ...args] } | { problem, code }     one command line; quotes group words; no shell, so `|`, `;` and `$()` are only characters
//   checkProbe(text, { env })             -> { argv } | { problem }                         the same, and the program must exist on this PATH (at saving)
//   decide({ probe, last, run, env, signal, cwd }) -> { run: true, hash?, output?, diff?, why } | { run: false, why: 'unchanged' }
//       last: { hash, output } | null: what was kept after the last successful run (inbox store `probeState`; tasks/index.mjs `task_probes`)
//   diffOf(old, new)                      a unified diff, at most DIFF_CHARS long
import { createHash } from 'node:crypto';
import { baseEnv, runProcess, which } from '../connectors/cli.mjs';

export const PROBE_LIMITS = Object.freeze({ chars: 2000, timeoutMs: 30_000, outputBytes: 262_144, keptChars: 8000, diffChars: 4000 });
const SAY = Object.freeze({ empty: 'Give the pre-check command.', long: 'The pre-check command is too long.', lines: 'The pre-check command is one line.', quote: 'The pre-check command has a quote that is not closed.', missing: 'The pre-check command cannot run.' });

const refuse = (key) => ({ problem: SAY[key], code: `probe_${key}` });

export function parseProbe(text) {
  const source = String(text ?? '').trim();
  if (!source) return refuse('empty');
  if (source.length > PROBE_LIMITS.chars) return refuse('long');
  if (/[\r\n\0]/.test(source)) return refuse('lines');
  const argv = [];
  let word = null;
  let quote = null;
  for (const char of source) {
    if (quote) {
      if (char === quote) quote = null;
      else word += char;
    } else if (char === '"' || char === "'") {
      quote = char;
      word ??= '';
    } else if (/\s/.test(char)) {
      if (word !== null) argv.push(word);
      word = null;
    } else word = (word ?? '') + char;
  }
  if (quote) return refuse('quote');
  if (word !== null) argv.push(word);
  return argv.length ? { argv } : refuse('empty');
}

export function checkProbe(text, { env = process.env } = {}) {
  const parsed = parseProbe(text);
  if (parsed.problem) return parsed;
  return which(parsed.argv[0], baseEnv(env)) ? parsed : refuse('missing');
}

const hashOf = (output) => createHash('sha256').update(output, 'utf8').digest('hex');

export function diffOf(old, next) {
  const before = String(old ?? '').split('\n');
  const after = String(next ?? '').split('\n');
  const had = new Set(before);
  const has = new Set(after);
  const lines = [...before.filter((line) => !has.has(line)).map((line) => `- ${line}`), ...after.filter((line) => !had.has(line)).map((line) => `+ ${line}`)];
  const text = lines.join('\n');
  return text.length > PROBE_LIMITS.diffChars ? `${text.slice(0, PROBE_LIMITS.diffChars)}\n… [diff cut]` : text;
}

/** Runs the command and says whether the collection is needed. Never throws: a command that cannot run is a collection that is needed. */
export async function decide({ probe, last = null, run = runProcess, env = process.env, signal, cwd }) {
  const parsed = checkProbe(probe, { env });
  if (parsed.problem) return { run: true, why: 'unusable' };
  const environment = baseEnv(env);
  const [file, ...args] = parsed.argv;
  const result = await run(which(file, environment), args, { cwd, env: environment, timeoutMs: PROBE_LIMITS.timeoutMs, maxBytes: PROBE_LIMITS.outputBytes, signal });
  if (result.failed || result.timedOut || result.truncated || result.code !== 0) return { run: true, why: 'failed' };
  const output = result.stdout;
  const hash = hashOf(output);
  const kept = { hash, output: output.length > PROBE_LIMITS.keptChars ? output.slice(0, PROBE_LIMITS.keptChars) : output };
  if (!last?.hash) return { run: true, why: 'first', ...kept };
  if (last.hash === hash) return { run: false, why: 'unchanged', ...kept };
  return { run: true, why: 'changed', ...kept, diff: diffOf(last.output, output) };
}
