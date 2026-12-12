// How long the plugin waits before it tries to reach Relay again (docs/relay.md, 「流程」; owner, 2026-12-09: 「应该使用 backoff 算法一直重试，到最后 60s 重试一次」).
//
// There is no "failed": a connection that cannot be made, or that drops, is tried again for ever, whatever the reason (Relay is not up, 429 for a used-up quota, 503, a refused signature),
// and the page says 正在连接… all the while. The waits are 1, 2, 4, 8, 16 and 32 seconds, then 60 seconds. Each is multiplied by a random number from 0.8 to 1 (only towards shorter,
// so 60 seconds is never exceeded) so that computers do not all come back in the same second after Relay has restarted. A connection that stayed up for 30 seconds starts over at 1 second.

export const RELAY_BACKOFF_MS = Object.freeze([1_000, 2_000, 4_000, 8_000, 16_000, 32_000]);
export const RELAY_BACKOFF_MAX_MS = 60_000;
export const RELAY_STABLE_MS = 30_000;

/** The wait after `failures` failed or dropped connections in a row (0 = the first). `random` returns a number in [0, 1). */
export function relayDelay(failures, random = Math.random) {
  const steps = Number.isSafeInteger(failures) && failures > 0 ? failures : 0;
  const base = steps < RELAY_BACKOFF_MS.length ? RELAY_BACKOFF_MS[steps] : RELAY_BACKOFF_MAX_MS;
  return Math.round(base * (0.8 + 0.2 * Math.min(Math.max(random(), 0), 0.999999)));
}

/** The number of failures in a row to carry on from when a connection has just ended: back to the start when it had held for `RELAY_STABLE_MS`. */
export function failuresAfter(failures, heldMs) {
  return heldMs >= RELAY_STABLE_MS ? 0 : failures;
}
