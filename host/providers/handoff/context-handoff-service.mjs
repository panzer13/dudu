// Ported from T3 Code, apps/server/src/orchestration-v2/ContextHandoffService.ts (pingdotgg/t3code @ ab70fea2): prepareProviderHandoff.
// Forks, side chats and v1 imports have no counterpart in a DSH session and are not ported.
import { randomUUID } from 'node:crypto';
import { DEFAULT_HANDOFF_TOKEN_CAP, handoffByteCap, handoffCoverage, historicalMessage, limitCommandOutput, renderHistory, selectHistory } from './handoff-budget.mjs';

export function prepareProviderHandoff(input, { tokenCap = DEFAULT_HANDOFF_TOKEN_CAP, now = Date.now } = {}) {
  const historyBudget = handoffByteCap(tokenCap);
  const runStatuses = new Map(input.runs?.map((run) => [run.id, run.status]));
  const coverage = handoffCoverage({ ...input, threadId: input.sourceThreadId ?? input.threadId });
  const selected = selectHistory({
    messages: input.items.flatMap((item) => {
      if ('skipped' in item) return [];
      const message = historicalMessage(limitCommandOutput(item));
      return message === null ? [] : [{ ...message, ...(item.runId === null ? {} : { runStatus: runStatuses.get(item.runId) }) }];
    }),
    coverage,
    budget: historyBudget,
  });
  const createdAt = now();
  return {
    id: randomUUID(),
    transferId: input.transferId ?? null,
    threadId: input.threadId,
    targetRunId: input.targetRunId,
    fromProviderThreadIds: Array.from(input.fromProviderThreadIds),
    toProviderThreadId: input.toProviderThreadId,
    coveredRunOrdinals: input.coveredRunOrdinals,
    strategy: input.strategy,
    status: 'ready',
    summaryMessageId: null,
    summaryText: renderHistory(selected.messages, selected.context),
    history: { messages: selected.messages, coverage, omittedItems: selected.omittedItems, omittedItemIds: selected.omittedItemIds },
    createdByProviderInstanceId: null,
    createdAt,
    updatedAt: createdAt,
  };
}
