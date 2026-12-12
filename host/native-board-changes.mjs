// Tells the phones that what the board shows has changed, at the moment it changes (owner, 2026-11-22: a red dot should come as fast as WeChat's, and a phone that asks every
// few seconds is neither fast nor cheap: "轮询只能作为保底").
//
// It sends nothing itself: `send(revision)` puts one small event on the phones' held connections (native-server.mjs, `broadcast`), and a phone that gets it reads the board again.
// A burst of changes is one event: the first change starts a short wait, everything that happens inside it is the same event, and two events are never closer than `minGapMs`.
//
// `shown(sessionId)` says whether the board can show a session at all. A collector's own conversation is on no board, yet it takes a turn every collection, and each turn used to be told
// as a change: with three collectors that was a silent push to the phone about every three minutes, day and night (`wake.jsonl`: 340 to 400 a day, where Apple asks for two or three an
// hour), and the App read the whole board each time it woke for nothing.

import { activityRevision } from './assistant/sessions/session-state.mjs';
import { understands } from './native-client.mjs';

// A phone that comes through Relay pays for every read of the board (it is about 85 KB, read again at each change: 250 times on the first busy day, half of all the traffic of the month, docs/relay.md,
// 「流量」), so it is told in a rhythm of its own: the first change at once, and what changes meanwhile as one more event at the end of this gap. The phones on the ordinary addresses keep the 0.4 s.
export const RELAY_BOARD_GAP_MS = 5_000;
export const pushesDirectly = (connection) => understands(connection.client, 'board.push') && connection.viaRelay !== true;
export const pushesThroughRelay = (connection) => understands(connection.client, 'board.push') && connection.viaRelay === true;

export function createBoardChanges({ send, invalidate, delayMs = 120, minGapMs = 400, now = Date.now, shown = () => true }) {
  let timer;
  let lastSentAt = -Infinity;
  let revision = 0;
  let closed = false;
  const seen = new Map();

  function changed() {
    if (closed) return;
    invalidate?.();
    if (timer) return;
    const wait = Math.max(delayMs, lastSentAt + minGapMs - now());
    timer = setTimeout(() => {
      timer = undefined;
      if (closed) return;
      lastSentAt = now();
      revision += 1;
      try { send(revision); } catch { /* A phone that cannot be told reads the board again on its own. */ }
    }, wait);
    timer.unref?.();
  }

  return {
    changed,
    /**
     * A session's published state moved: a turn began or ended, a question or an answer was recorded. `attention` is what the session's activity projection says now; it is
     * compared with what it said the last time, so that the many events of a running turn that change nothing a phone shows are not told.
     */
    sessionChanged(id, attention) {
      if (!shown(id)) return;
      const mark = `${activityRevision(attention)}:${attention?.pending?.seq ?? -1}`;
      if (seen.get(id) === mark) return;
      seen.set(id, mark);
      changed();
    },
    close() {
      closed = true;
      clearTimeout(timer);
      timer = undefined;
      seen.clear();
    },
  };
}
