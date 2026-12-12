import assert from 'node:assert/strict';
import { test } from 'node:test';
import { cachedModels, forgetModels, loadModels } from '../host/dudu-plugin/ui/issues/model-cache.js';

test('the models of an agent are read once for everything that asks, kept for three hours, and an old list is served while a new one is read', async () => {
  let clock = 0;
  let reads = 0;
  const read = async () => ({ outcome: 'success', models: [], version: ++reads });
  const now = () => clock;
  // Two forms ask at the same moment: one read.
  const [a, b] = await Promise.all([loadModels('codex', read, now), loadModels('codex', read, now)]);
  assert.equal(reads, 1);
  assert.equal(a, b);
  assert.equal(cachedModels('codex'), a);
  // Within three hours nothing is read.
  clock = 3 * 3600_000 - 1;
  assert.equal(await loadModels('codex', read, now), a);
  assert.equal(reads, 1);
  // After them the kept list answers at once and a new one is read, silently.
  clock += 2;
  assert.equal(await loadModels('codex', read, now), a);
  await new Promise((done) => setImmediate(done));
  assert.equal(reads, 2);
  assert.equal(cachedModels('codex').version, 2);
  // A change of the providers forgets them.
  forgetModels();
  assert.equal(cachedModels('codex'), undefined);
});
