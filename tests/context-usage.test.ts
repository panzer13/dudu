import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createContextUsageTracker, hasNativeContextUsage } from '../host/providers/context-usage.mjs';

// Guards the one non-obvious rule: a reading only appears once both the model's real capacity and a real
// usage sample are known, and it never leaks the sentinel dudu reports to DSH itself (see harness-bridge.mjs).

test('prefers a complete native context reading over the plugin meter', () => {
  assert.equal(hasNativeContextUsage({ contextWindow: 128_000, pressureTokens: 23_000 }), true);
  assert.equal(hasNativeContextUsage({ contextWindow: 128_000, projectedTokens: 0 }), true);
  assert.equal(hasNativeContextUsage({ contextWindow: Number.MAX_SAFE_INTEGER, pressureTokens: 23_000 }), false);
  assert.equal(hasNativeContextUsage({ contextWindow: 128_000 }), false);
  assert.equal(hasNativeContextUsage(null), false);
});

test('no reading before both a model capacity and a usage sample are recorded', () => {
  const tracker = createContextUsageTracker();
  assert.equal(tracker.snapshotOf('s1'), undefined);
  tracker.recordUsage('s1', 'claude', 'opus', 1000);
  assert.equal(tracker.snapshotOf('s1'), undefined, 'usage alone, with no known capacity, is not a reading');
  tracker.recordCapacity('claude', 'opus', 200_000);
  tracker.recordUsage('s1', 'claude', 'opus', 1000);
  assert.deepEqual(tracker.snapshotOf('s1'), { contextWindow: 200_000, usedTokens: 1000 });
});

test('a later usage sample replaces the earlier one, for the same session', () => {
  const tracker = createContextUsageTracker();
  tracker.recordCapacity('codex', 'gpt', 100_000);
  tracker.recordUsage('s1', 'codex', 'gpt', 40_000);
  tracker.recordUsage('s1', 'codex', 'gpt', 55_000);
  assert.deepEqual(tracker.snapshotOf('s1'), { contextWindow: 100_000, usedTokens: 55_000 });
});

test('an agent that comes back to a conversation is measured by its own last turn (a handoff budget)', () => {
  const tracker = createContextUsageTracker();
  tracker.recordCapacity('claude', 'opus', 200_000);
  tracker.recordCapacity('codex', 'gpt', 100_000);
  tracker.recordUsage('s1', 'claude', 'opus', 150_000);
  tracker.recordUsage('s1', 'codex', 'gpt', 20_000);
  assert.deepEqual(tracker.usageOf('s1', 'claude'), { usedTokens: 150_000, maxTokens: 200_000 });
  assert.deepEqual(tracker.usageOf('s1', 'codex'), { usedTokens: 20_000, maxTokens: 100_000 });
  assert.equal(tracker.usageOf('s1', 'agy'), null, 'an agent that never ran here has no reading');
  assert.deepEqual(tracker.snapshotOf('s1'), { contextWindow: 100_000, usedTokens: 20_000 }, 'the page still shows the latest turn');
  assert.deepEqual(tracker.snapshotOf('s1', 'claude', 'opus'), { contextWindow: 200_000, usedTokens: 150_000 });
  assert.equal(tracker.snapshotOf('s1', 'claude', 'haiku'), undefined);
});

test('capacity is keyed by provider and model, never confused across either', () => {
  const tracker = createContextUsageTracker();
  tracker.recordCapacity('claude', 'opus', 200_000);
  tracker.recordCapacity('codex', 'opus', 300_000);
  tracker.recordUsage('s1', 'claude', 'opus', 1000);
  tracker.recordUsage('s2', 'codex', 'opus', 1000);
  assert.equal(tracker.snapshotOf('s1')?.contextWindow, 200_000);
  assert.equal(tracker.snapshotOf('s2')?.contextWindow, 300_000);
});

test('a non-positive, missing or host-only capacity is never recorded', () => {
  const tracker = createContextUsageTracker();
  tracker.recordCapacity('claude', 'opus', 0);
  tracker.recordCapacity('claude', 'haiku', -5);
  tracker.recordCapacity('claude', 'sonnet', undefined as unknown as number);
  tracker.recordCapacity('claude', 'sentinel', Number.MAX_SAFE_INTEGER);
  tracker.recordUsage('s1', 'claude', 'opus', 1000);
  tracker.recordUsage('s2', 'claude', 'haiku', 1000);
  tracker.recordUsage('s3', 'claude', 'sonnet', 1000);
  tracker.recordUsage('s4', 'claude', 'sentinel', 1000);
  assert.equal(tracker.snapshotOf('s1'), undefined);
  assert.equal(tracker.snapshotOf('s2'), undefined);
  assert.equal(tracker.snapshotOf('s3'), undefined);
  assert.equal(tracker.snapshotOf('s4'), undefined);
});

test('old sessions are forgotten once the tracked count passes its bound, so it cannot grow without end', () => {
  const tracker = createContextUsageTracker({ max: 2 });
  tracker.recordCapacity('claude', 'opus', 200_000);
  tracker.recordUsage('s1', 'claude', 'opus', 1000);
  tracker.recordUsage('s2', 'claude', 'opus', 1000);
  tracker.recordUsage('s3', 'claude', 'opus', 1000);
  assert.equal(tracker.snapshotOf('s1'), undefined, 's1 is the oldest and is evicted');
  assert.notEqual(tracker.snapshotOf('s2'), undefined);
  assert.notEqual(tracker.snapshotOf('s3'), undefined);
});
