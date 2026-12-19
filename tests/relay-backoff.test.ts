import assert from 'node:assert/strict';
import test from 'node:test';
import { RELAY_BACKOFF_MAX_MS, RELAY_STABLE_MS, failuresAfter, relayDelay } from '../host/relay-backoff.mjs';

// docs/relay.md, 「流程」: 1, 2, 4, 8, 16, 32 seconds, then 60 seconds; each times 0.8 to 1 (only shorter, so never more than 60 s); a connection that held for 30 seconds starts over.
test('Relay is tried again with waits that grow to 60 seconds and never past it', () => {
  const full = (failures: number) => relayDelay(failures, () => 0.999999);
  assert.deepEqual([0, 1, 2, 3, 4, 5, 6, 7, 50].map(full), [1000, 2000, 4000, 8000, 16000, 32000, 60000, 60000, 60000]);
  for (let failures = 0; failures < 12; failures += 1) {
    const base = relayDelay(failures, () => 0.999999);
    assert.ok(relayDelay(failures, () => 0) >= Math.round(base * 0.8) - 1, 'the shortest is 0.8 of the wait');
    assert.ok(relayDelay(failures, () => 0.5) <= base);
    assert.ok(relayDelay(failures, () => 0.999999) <= RELAY_BACKOFF_MAX_MS);
  }
  assert.equal(relayDelay(-3, () => 0.999999), 1000);
  assert.equal(relayDelay(Number.NaN, () => 0.999999), 1000);
});

test('a connection that held for 30 seconds starts the waits over, a shorter one does not', () => {
  assert.equal(failuresAfter(5, RELAY_STABLE_MS), 0);
  assert.equal(failuresAfter(5, RELAY_STABLE_MS - 1), 5);
  assert.equal(failuresAfter(5, 0), 5);
});
