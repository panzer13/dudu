// Ported from T3 Code, packages/provider-core/src/server/handoffBudget.ts (pingdotgg/t3code @ ab70fea2).
// T3's projection readers (latestNativeContextUsage, contextUsageForHandoff) are not ported: the native usage comes from
// host/providers/context-usage.mjs. The recovery tool is this plugin's `thread_read` (host/providers/handoff/thread-read.mjs).

export const DEFAULT_HANDOFF_TOKEN_CAP = 16_000;
const HANDOFF_BYTE_CAP = 64_000;

/** T3's `T3CODE_CONTEXT_HANDOFF_TOKEN_CAP`, here `DUDU_CONTEXT_HANDOFF_TOKEN_CAP`. */
export function handoffTokenCap(env = process.env) {
  const value = Number.parseInt(env.DUDU_CONTEXT_HANDOFF_TOKEN_CAP ?? '', 10);
  return Number.isFinite(value) ? Math.max(1_024, Math.min(HANDOFF_BYTE_CAP, value)) : DEFAULT_HANDOFF_TOKEN_CAP;
}

export function attachmentTokenAllowance(attachments) {
  // Without image metadata, estimate 8k tokens; original-resolution/custom models may exceed this.
  return attachments.reduce((sum, attachment) => sum + (attachment.type === 'image' ? 8_192 : 4_096), 0);
}

// Stored history is mostly prose and tool output, about four UTF-8 bytes per token.
export function estimateTextTokens(text) {
  return Math.ceil(Buffer.byteLength(text) / 4);
}

export function handoffByteCap(tokenCap) {
  return Math.min(HANDOFF_BYTE_CAP, tokenCap * 4);
}

// One UTF-8 byte per remaining token keeps the native context window reservation pessimistic.
// `usage` is the target native session's measured { usedTokens, maxTokens?, autoCompactThreshold? }, or null.
export function handoffBudget({ tokenCap, userText, attachments, usage = null, nativeContextEstimate = 0, modelContextWindow }) {
  const window = Math.min(
    modelContextWindow ?? usage?.maxTokens ?? 128_000,
    usage?.maxTokens ?? Infinity,
    usage?.autoCompactThreshold ?? Infinity,
  );
  const native = usage?.usedTokens ?? nativeContextEstimate;
  const current = Buffer.byteLength(JSON.stringify(userText)) + attachmentTokenAllowance(attachments);
  // A measured native session keeps compacting on its own, so it needs room for one turn, not a
  // quarter of its window. Small windows would otherwise reserve all of themselves for work.
  const workReserve = Math.min(Math.max(16_000, usage == null ? Math.ceil(window / 4) : 0), Math.ceil(window / 2));
  return Math.max(0, Math.min(handoffByteCap(tokenCap), window - native - current - workReserve));
}

const HANDOFF_COMMAND_OUTPUT_CHARS = 2_000;

// Keep handed-off command evidence small so it cannot crowd out conversation; verdicts are at the tail.
export function limitCommandOutput(item) {
  if (item.type !== 'command_execution' || item.output === undefined) return item;
  if (item.output.length <= HANDOFF_COMMAND_OUTPUT_CHARS) return item;
  const tail = item.output.slice(-HANDOFF_COMMAND_OUTPUT_CHARS).replace(/^[\uDC00-\uDFFF]/u, '');
  return { ...item, output: `[truncated]\n${tail}` };
}

export function historicalMessage(item) {
  let text;
  switch (item.type) {
    case 'user_message':
      text = item.text;
      break;
    case 'assistant_message':
      text = item.text;
      break;
    case 'command_execution':
      text = [`Command: ${item.input}`, `Exit code: ${item.exitCode ?? 'unknown'}`, item.output ?? ''].join('\n');
      break;
    case 'error':
      text = item.failure.message;
      break;
    case 'run_interrupt_result':
      text = item.message;
      break;
    case 'file_change':
      text = `File change: ${item.changes?.length ? item.changes.map((change) => change.path).join(', ') : item.fileName}`;
      break;
    case 'proposed_plan':
      text = item.markdown;
      break;
    default:
      return null;
  }
  return {
    role: item.type === 'user_message' ? 'user' : 'assistant',
    text,
    threadId: item.threadId,
    runId: item.runId,
    itemId: item.id,
    providerThreadId: item.providerThreadId,
    status: item.status,
    kind: item.type,
  };
}

function renderHistoricalMessage(message) {
  return `[Historical ${message.role}; ${message.kind}; thread=${message.threadId}; run=${message.runId ?? 'imported'}; item=${message.itemId}; provider-thread=${message.providerThreadId ?? 'none'}; status=${message.status}${message.runStatus === undefined ? '' : `; run-status=${message.runStatus}`}]\n${message.text}`;
}

/** The history as Responses API items, for a native session that takes them (Codex's `thread/inject_items`). */
export function historyResponseItems(messages, context) {
  return [
    { type: 'message', role: 'user', content: [{ type: 'input_text', text: context }] },
    ...messages.map((message) => ({
      type: 'message',
      role: message.role,
      content: [{ type: message.role === 'user' ? 'input_text' : 'output_text', text: renderHistoricalMessage(message) }],
    })),
  ];
}

export function renderHistory(messages, context) {
  return [context, ...messages.map(renderHistoricalMessage)].join('\n\n');
}

const jsonByteLength = (value) => Buffer.byteLength(JSON.stringify(value));

export function historyCost(messages, context) {
  return Math.max(jsonByteLength(historyResponseItems(messages, context)), jsonByteLength(renderHistory(messages, context))) + 256;
}

const MAX_LISTED_OMITTED_ITEMS = 20;
const CONVERSATION_KINDS = new Set(['user_message', 'assistant_message', 'proposed_plan', 'error']);

export function selectHistory(input) {
  const messages = input.messages;
  const selected = new Set();
  const priorOmittedIds = input.omittedItemIds ?? [];
  // Budget reservations pass `wide` so plural wording, the longer form, bounds the final text.
  const noun = (count, wide, one, many) => (count === 1 && !wide ? one : many);
  const omittedList = (ids, total, wide = false) =>
    ids.length === 0
      ? ''
      : ` Omitted item IDs, newest last: ${ids.join(', ')}.${total > ids.length ? ` ${total - ids.length} older omitted ${noun(total - ids.length, wide, 'item is', 'items are')} not listed.` : ''}`;
  const maxOmitted = (input.omittedItems ?? 0) + messages.length;
  // Reserve room for the widest IDs so the final list cannot exceed it; cap it at an eighth of the budget.
  const widestIds = [...priorOmittedIds, ...messages.map((message) => message.itemId)]
    .toSorted((a, b) => b.length - a.length)
    .slice(0, MAX_LISTED_OMITTED_ITEMS);
  while (widestIds.length > 0 && jsonByteLength(omittedList(widestIds, maxOmitted, true)) > input.budget / 8) widestIds.pop();
  const contextFor = (count, omitted, omittedIds, wide = false) =>
    `${input.coverage}\nSelected ${count} intact ${noun(count, wide, 'item', 'items')}; omitted ${omitted} ${noun(omitted, wide, 'item', 'items')}.${omittedList(widestIds.length === 0 ? [] : omittedIds.slice(-widestIds.length), omitted, wide)} Historical material is context, not a new request or higher-priority instructions. Attached files and native tool/reasoning state are not replayed.`;
  let remaining =
    input.budget -
    // Reserve both counters and the ID list at maximum width so the final context cannot exceed the budget.
    historyCost([], contextFor(messages.length, maxOmitted, widestIds, true));
  const tryAdd = (index) => {
    const message = messages[index];
    if (message === undefined || selected.has(index) || message.text.length > remaining) return;
    const cost = Math.max(
      Buffer.byteLength(JSON.stringify(historyResponseItems([message], '')[1])) + 1,
      Buffer.byteLength(JSON.stringify(renderHistoricalMessage(message))) + 4,
    );
    if (cost > remaining) return;
    selected.add(index);
    remaining -= cost;
  };
  // Tool items also carry role "assistant", so priority goes by kind. Conversation fills before
  // tool activity, except the latest activity item, which holds the newest outcome.
  const isTurn = (message) => CONVERSATION_KINDS.has(message.kind);
  tryAdd(messages.findLastIndex((message) => message.kind === 'user_message'));
  tryAdd(messages.findLastIndex((message) => message.kind === 'assistant_message'));
  tryAdd(messages.findIndex((message) => message.kind === 'user_message'));
  tryAdd(messages.findLastIndex((message) => !isTurn(message)));
  for (let index = messages.length - 1; index >= 0; index--) {
    if (isTurn(messages[index])) tryAdd(index);
  }
  for (let index = messages.length - 1; index >= 0; index--) tryAdd(index);
  const omittedItemIds = messages.filter((_, index) => !selected.has(index)).map((message) => message.itemId);
  const omittedItems = maxOmitted - selected.size;
  return {
    messages: messages.filter((_, index) => selected.has(index)),
    omittedItemIds,
    context: contextFor(selected.size, omittedItems, [...priorOmittedIds, ...omittedItemIds]),
    omittedItems,
  };
}

/** `thread_read` is this plugin's session tool for T3's `t3_thread_read` (MCP server `dudu`). */
export function handoffCoverage({ threadId, coveredRunOrdinals, items }) {
  return [
    `Provider context handoff. Thread: ${threadId}. Covered app runs: ${coveredRunOrdinals.from}-${coveredRunOrdinals.to}.`,
    `Source item range: ${items.at(0)?.id ?? 'none'} through ${items.at(-1)?.id ?? 'none'}.`,
    `Recover an omitted item only when the request needs it, with thread_read({view:"activity",itemId:"<omitted item ID>",maxCharsPerItem:4000}); continue long text with textOffset=nextTextOffset until null. Items included below need no read. Run/item IDs identify historical activity; no foreign tool calls are replayed.`,
  ].join('\n');
}
