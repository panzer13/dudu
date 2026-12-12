// Ported from T3 Code, apps/server/src/orchestration-v2/ContextHandoffDelivery.ts (pingdotgg/t3code @ ab70fea2).
// Effect is replaced by async functions; a handoff's `delivery.nativeThreadId` is the target's native session id.
import { historyCost, renderHistory, selectHistory } from './handoff-budget.mjs';

// A first word with a second slash is a path, not a command.
const SLASH_COMMAND = /^\s*\/[^\s/]+(?:\s|$)/u;
// agy runs a known command found anywhere in the prompt, so a word joiner keeps quoted ones inert.
const QUOTED_SLASH_COMMAND = /(?<=^|\s)\/(?=[^\s/]+(?:\s|$))/gu;
const quoteSlashCommands = (text) => text.replace(QUOTED_SLASH_COMMAND, '/⁠');

/** Providers only run a native command that opens the prompt, so its turn defers inline context to the next one. */
export const isSlashCommandMessage = (message) => message.role === 'user' && SLASH_COMMAND.test(message.text);

/** The provider prompt for a turn that carries inline context ahead of the user's text. */
export const withInlineContext = (context, userText) => (context === '' ? userText : `${context}\n\nUser message:\n${userText}`);

export class ContextHandoffBudgetError extends Error {
  constructor() { super('The context handoff does not fit the native context window.'); this.name = 'ContextHandoffBudgetError'; }
}

export class ContextHandoffDeliveryUncertainError extends Error {
  constructor() { super('Historical context delivery is uncertain; replace the native thread before retrying.'); this.name = 'ContextHandoffDeliveryUncertainError'; }
}

const NONE = Object.freeze({ context: '', delivered: async () => {}, unsent: async () => {}, inlineHandoffs: [] });

/**
 * Persist around injection; ambiguous delivery requires a fresh native thread. Call unsent if refused before prompt consumption.
 * `nativeThreadId` is the target's native session (undefined for one not opened yet); `inject(history)` resolves true when the
 * native session took the history, false when it cannot (then the history goes inline).
 */
export async function deliverContextHandoffs(input) {
  const { nativeThreadId } = input;
  const pending = input.handoffs.filter(
    (handoff) => nativeThreadId === undefined || handoff.delivery?.nativeThreadId !== nativeThreadId || handoff.delivery.status === 'pending',
  );
  if (pending.length === 0 || (input.deferInline && input.inject === undefined)) return NONE;
  const budget = typeof input.budget === 'number' ? input.budget : await input.budget();
  let coverage = pending
    .map((handoff) => `Context handoff (${handoff.strategy === 'fork_delta_summary' ? 'merge_back / fork_delta_summary' : handoff.strategy}):\n${
      handoff.history?.coverage
      ?? `From thread ${handoff.threadId}, runs ${handoff.coveredRunOrdinals.from}-${handoff.coveredRunOrdinals.to}. Recover history with thread_read, view=activity, afterPosition=-1; paginate with afterPosition=nextPosition, and use itemId/textOffset for long items.`
    }`)
    .join('\n');
  if (historyCost([], coverage) > Math.min(4_000, budget / 2)) {
    const strategies = Array.from(new Set(pending.map((handoff) => handoff.strategy)));
    coverage = `Context handoff (${strategies.join(', ')}). ${pending.length} handoff records; detailed coverage references omitted. Recover an omitted item only when the request needs it, with thread_read({view:"activity",itemId:"<omitted item ID>",maxCharsPerItem:4000}); continue long text with textOffset=nextTextOffset until null. Follow fork/handoff source references in activity. Items included below need no read.`;
  }
  const seen = new Set(input.alreadyDeliveredItemIds ?? []);
  const messages = pending
    .flatMap((handoff) => handoff.history?.messages ?? [])
    .filter((message) => {
      if (seen.has(message.itemId)) return false;
      seen.add(message.itemId);
      return true;
    })
    .map((message) => ({ ...message, text: quoteSlashCommands(message.text) }));
  const oldContext = quoteSlashCommands(pending.filter((handoff) => handoff.history === undefined).map((handoff) => handoff.summaryText).join('\n\n'));
  const fullCoverage = oldContext && historyCost([], `${coverage}\n${oldContext}`) + 512 <= budget ? `${coverage}\n${oldContext}` : coverage;
  const selected = selectHistory({
    messages,
    coverage: fullCoverage,
    omittedItems: pending.reduce((sum, handoff) => sum + (handoff.history?.omittedItems ?? 0), 0),
    omittedItemIds: pending.flatMap((handoff) => handoff.history?.omittedItemIds ?? []),
    budget,
  });
  if (historyCost(selected.messages, selected.context) > budget) {
    if (input.deferInline) return NONE;
    throw new ContextHandoffBudgetError();
  }
  const omittedItemIds = new Set(selected.omittedItemIds);
  const persist = async (status) => {
    for (const handoff of pending) {
      await input.persist({
        ...handoff,
        ...(nativeThreadId === undefined ? {} : {
          delivery: {
            nativeThreadId,
            status,
            ...(input.runId === undefined ? {} : { runId: input.runId }),
            omittedItemIds: [
              ...(handoff.history?.omittedItemIds ?? []),
              ...(handoff.history?.messages ?? []).filter((message) => omittedItemIds.has(message.itemId)).map((message) => message.itemId),
            ],
            itemIds: selected.messages
              .filter((message) => handoff.history?.messages.some((candidate) => candidate.itemId === message.itemId))
              .map((message) => message.itemId),
          },
        }),
      });
    }
  };
  if (input.inject !== undefined && nativeThreadId !== undefined) {
    if (pending.some((handoff) => handoff.delivery?.nativeThreadId === nativeThreadId && handoff.delivery.status === 'pending')) {
      throw new ContextHandoffDeliveryUncertainError();
    }
    await persist('pending');
    const injected = await input.inject({ messages: selected.messages, context: selected.context });
    if (injected) {
      await persist('injected');
      return NONE;
    }
  } else {
    await persist('pending');
  }
  if (input.deferInline) {
    // Compaction cannot carry inline transcripts; retain for the next turn if native injection is unsupported.
    for (const handoff of pending) await input.persist(handoff);
    return NONE;
  }
  return {
    context: renderHistory(selected.messages, selected.context),
    delivered: () => persist('inline'),
    unsent: async () => { for (const handoff of pending) await input.persist(handoff); },
    inlineHandoffs: pending,
  };
}
