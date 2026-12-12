// T3 Code's `t3_thread_read` (apps/server/src/mcp/toolkits/orchestrator, contracts OrchestratorMcpThreadReadInput, pingdotgg/t3code
// @ ab70fea2) for the conversation the agent is in: a handed-over agent reads back what the handoff omitted. Item ids are the ones the
// handoff names (`e<seq>`, host/providers/handoff/history.mjs). Only this conversation: no other DSH session is readable here.
import { readThread } from './history.mjs';
import { historicalMessage } from './handoff-budget.mjs';

const clamp = (value, max, fallback) => (Number.isInteger(value) && value > 0 ? Math.min(value, max) : fallback);
const CONVERSATION = new Set(['user_message', 'assistant_message']);

export const THREAD_READ_DESCRIPTION = 'Read this conversation\'s history. View `messages` (default) or `activity` (all items). Newest first; older: `beforePosition=earlierPosition`; from the start: `afterPosition=-1`, then `nextPosition`. Cut-off text: `itemId`, `textOffset=nextTextOffset`.';

export const THREAD_READ_SCHEMA = {
  type: 'object', additionalProperties: false,
  properties: {
    itemId: { type: 'string', description: 'An item id named by the context handoff (e<seq>).' },
    textOffset: { type: 'integer', minimum: 0 },
    view: { type: 'string', enum: ['messages', 'activity'] },
    afterPosition: { type: 'integer', minimum: -1 },
    beforePosition: { type: 'integer', minimum: 0 },
    limit: { type: 'integer', minimum: 1, description: 'Max 100.' },
    maxCharsPerItem: { type: 'integer', minimum: 1, description: 'Max 20000.' },
  },
};

/** -> the JSON the tool answers with. `events` are the DSH session's own; `threadId` its key. */
export function readThreadPage(events, threadId, input = {}) {
  const { items, runs } = readThread(events, threadId);
  const maxChars = clamp(input.maxCharsPerItem, 20_000, 4_000);
  const ordinalOf = new Map(runs.map((run) => [run.id, run.ordinal]));
  const render = (item, position, offset = 0) => {
    const message = historicalMessage(item);
    const full = message?.text ?? '';
    const slice = full.slice(offset, offset + maxChars);
    const next = offset + slice.length < full.length ? offset + slice.length : null;
    return {
      position, itemId: item.id, kind: item.type, role: message?.role ?? 'assistant', run: ordinalOf.get(item.runId) ?? null,
      providerThread: item.providerThreadId ?? null, status: item.status, text: slice, nextTextOffset: next,
    };
  };
  const view = input.view === 'activity' || input.itemId ? items : items.filter((item) => CONVERSATION.has(item.type));
  if (typeof input.itemId === 'string') {
    const position = view.findIndex((item) => item.id === input.itemId);
    if (position < 0) return { threadId, error: `No item ${input.itemId} in this conversation.` };
    return { threadId, items: [render(view[position], position, Number.isInteger(input.textOffset) ? input.textOffset : 0)] };
  }
  const limit = clamp(input.limit, 100, 20);
  if (Number.isInteger(input.afterPosition)) {
    const start = input.afterPosition + 1;
    const page = view.slice(start, start + limit).map((item, index) => render(item, start + index));
    const nextPosition = start + page.length < view.length ? start + page.length - 1 : null;
    return { threadId, items: page, nextPosition };
  }
  const end = Number.isInteger(input.beforePosition) ? Math.min(input.beforePosition, view.length) : view.length;
  const start = Math.max(0, end - limit);
  const page = view.slice(start, end).map((item, index) => render(item, start + index)).reverse();
  return { threadId, items: page, earlierPosition: start > 0 ? start : null };
}
