import { isDeepStrictEqual } from 'node:util';

export const CONVERSATION_SYNC = 'conversation.sync';
export const COMPACT_TOOL_REFERENCES = 'conversation.tools.compact';

function changedRows(previous, current, key) {
  const byKey = new Map(previous.map((row) => [row[key], row]));
  return current.filter((row) => !isDeepStrictEqual(byKey.get(row[key]), row));
}

function liveUpdate(previous, current, compactToolReferences) {
  if (!current || previous?.id !== current.id) return current;
  const next = { ...current };
  for (const field of ['text', 'reasoning']) {
    if (previous[field] && current[field]?.startsWith(previous[field])) {
      next[`${field}Append`] = current[field].slice(previous[field].length);
      delete next[field];
    }
  }
  if (compactToolReferences && (Array.isArray(current.calls) || Array.isArray(previous.calls))) {
    const currentCalls = Array.isArray(current.calls) ? current.calls : previous.calls;
    const previousCalls = new Map((previous.calls ?? []).map((call) => [call.id, call]));
    const currentIds = new Set(currentCalls.map((call) => call.id));
    const upsert = currentCalls.filter((call) => !isDeepStrictEqual(previousCalls.get(call.id), call));
    const removed = [...previousCalls.keys()].filter((id) => !currentIds.has(id));
    delete next.calls;
    next.callsDelta = { upsert, removed }; // also when both are empty: a phone that gets neither `calls` nor `callsDelta` shows no calls
  }
  return next;
}

function transcriptUpdate(previous, current, compactToolReferences) {
  // The window can advance while a phone is away. A disjoint window needs
  // a new baseline, with its own backwards pagination boundary.
  if (current.throughSeq < previous.throughSeq || current.beforeSeq > previous.throughSeq + 1) return current;
  const ids = new Set(current.entries.map((entry) => entry.id));
  return {
    ...current,
    incremental: true,
    entries: changedRows(previous.entries, current.entries, 'id'),
    removed: previous.entries.filter((entry) => entry.seq >= current.beforeSeq && !ids.has(entry.id)).map((entry) => entry.id),
    turns: changedRows(previous.turns, current.turns, 'turn'),
    ...(current.tools ? {
      tools: Object.fromEntries(Object.entries(current.tools)
        .filter(([id, call]) => !isDeepStrictEqual(previous.tools?.[id], call))),
    } : {}),
    hidden: current.hidden?.filter((seq) => !previous.hidden?.includes(seq)),
    live: liveUpdate(previous.live, current.live, compactToolReferences),
  };
}

/** The resume cut comes from a contiguous window previously saved by this phone. */
function resumeTranscript(transcript, since, anchor) {
  if (!Number.isSafeInteger(since) || since < transcript.beforeSeq - 1 || since > transcript.throughSeq) return transcript;
  return {
    ...transcript,
    incremental: true,
    // A command or handoff can gain fields after its entry first appears.
    // Include those entries in the overlap after time away.
    entries: transcript.entries.filter((entry) => (Number.isSafeInteger(anchor) && entry.seq === anchor) || entry.seq > since || entry.seq < transcript.beforeSeq
      || entry.type === 'command' || entry.handoff),
    turns: transcript.turns.filter((turn) => turn.lastSeq > since || turn.end === undefined),
    ...(transcript.tools ? {
      tools: Object.fromEntries(Object.entries(transcript.tools)
        .filter(([, call]) => call.seq > since || call.resultSeq > since)),
    } : {}),
  };
}

/** One acknowledged baseline and at most one unacknowledged response per watch. */
export function createConversationSync(watchId, initial, since, read, anchor, { compactToolReferences = false } = {}) {
  const cursor = (sequence) => `${watchId}:${sequence}`;
  const first = structuredClone(initial);
  let baseline = { detail: first, sequence: 0 };
  let pending;
  let dirty = false;
  return {
    watchId,
    initial: {
      ...first,
      transcript: resumeTranscript(first.transcript, since, anchor),
      conversationCursor: cursor(0),
    },
    changed() { dirty = true; },
    poll(known) {
      if (pending && known === cursor(pending.sequence)) {
        baseline = pending;
        pending = undefined;
      }
      if (known !== cursor(baseline.sequence)) return { syncBase: known, reset: true };
      if (pending) return pending.reply;
      if (!dirty) return null;
      dirty = false;
      const detail = structuredClone(read());
      if (isDeepStrictEqual(baseline.detail, detail)) return null;
      const sequence = baseline.sequence + 1;
      const reply = {
        ...detail,
        transcript: transcriptUpdate(baseline.detail.transcript, detail.transcript, compactToolReferences),
        syncBase: known, conversationCursor: cursor(sequence), watchId,
      };
      pending = { detail, sequence, reply };
      return reply;
    },
  };
}
