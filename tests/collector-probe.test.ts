// The pre-check command of a collector or a task (host/assistant/collectors/probe.mjs): how a line is read, and when a collection is needed.
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { test } from 'node:test';
import { checkProbe, decide, diffOf, parseProbe, PROBE_LIMITS } from '../host/assistant/collectors/probe.mjs';

const ok = (stdout: string) => async () => ({ code: 0, stdout, stderr: '', timedOut: false, truncated: false, failed: null });
const last = (output: string) => ({ hash: createHash('sha256').update(output).digest('hex'), output });

test('a command line is read into a program and its arguments, with no shell: quotes group words and `|` or `$()` are plain characters', () => {
  assert.deepEqual(parseProbe(`lark-cli im list --chat-id 'oc 1' --q "a | b" $(x)`).argv, ['lark-cli', 'im', 'list', '--chat-id', 'oc 1', '--q', 'a | b', '$(x)']);
  assert.ok(parseProbe('').problem);
  assert.ok(parseProbe('a\nb').problem);
  assert.equal(parseProbe('a "b').code, 'probe_quote');
  assert.ok(parseProbe('x'.repeat(PROBE_LIMITS.chars + 1)).problem);
  assert.equal(checkProbe('no-such-program-here').code, 'probe_missing', 'the program has to be on the PATH');
  assert.ok(!checkProbe('node -v').problem);
});

test('the collection runs the first time, when the output changed, and when the command cannot run or fails; otherwise it is skipped', async () => {
  const base = { probe: 'node x' };
  assert.deepEqual((await decide({ ...base, last: null, run: ok('a') })).why, 'first');
  assert.equal((await decide({ ...base, last: last('a'), run: ok('a') })).run, false);
  const changed: any = await decide({ ...base, last: last('a\nb'), run: ok('a\nc') });
  assert.deepEqual([changed.run, changed.why], [true, 'changed']);
  assert.match(changed.diff, /- b\n\+ c/);
  assert.equal((await decide({ ...base, last: last('a'), run: async () => ({ code: 1, stdout: 'a', stderr: '', failed: null }) })).why, 'failed');
  assert.equal((await decide({ ...base, last: last('a'), run: async () => ({ code: null, stdout: '', stderr: '', timedOut: true, failed: null }) })).why, 'failed');
  assert.equal((await decide({ ...base, probe: 'no-such-program-here', last: last('a'), run: ok('a') })).why, 'unusable');
  assert.equal(diffOf('x', 'x'), '');
});
