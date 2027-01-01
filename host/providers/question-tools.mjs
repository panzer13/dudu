import { randomUUID } from 'node:crypto';
import { matchedOption, validateAnswers } from '../native-conversation.mjs';

// The existing DSH ask_user_question contract. The host supplies its actual question
// schema; the handler always uses a blocking request so the answer goes back to the
// native tool call, rather than becoming an unrelated DSH user message after a timeout.
export const QUESTION_TOOL = 'ask_user_question';
/** What a harness is told that asks while no turn of the conversation is running. */
export const NOT_RUNNING = 'The harness is not running this turn.';
const DESCRIPTION = 'Ask the user a concise question when you need confirmation, a choice, or missing information before proceeding.';
const bad = () => { throw new Error('Invalid ask_user_question arguments.'); };
const record = (value) => value !== null && typeof value === 'object' && !Array.isArray(value);
const word = (value, max = 60_000) => typeof value === 'string' && value.trim().length > 0 && value.length <= max;

/** Validate untrusted MCP arguments before calling the same DSH service as its own tool. */
export function questionInput(input) {
  if (!record(input) || !Array.isArray(input.questions) || !input.questions.length || input.questions.length > 100) bad();
  const ids = new Set();
  return input.questions.map((item) => {
    if (!record(item) || !word(item.id, 512) || ids.has(item.id) || !word(item.question)
      || item.header !== undefined && !word(item.header, 2000)
      || item.multi_select !== undefined && typeof item.multi_select !== 'boolean') bad();
    ids.add(item.id);
    let options;
    if (item.options !== undefined) {
      if (!Array.isArray(item.options) || item.options.length > 100) bad();
      const labels = new Set();
      options = item.options.map((option) => {
        if (!record(option) || !word(option.label, 2000) || labels.has(option.label)
          || option.description !== undefined && (typeof option.description !== 'string' || option.description.length > 60_000)) bad();
        labels.add(option.label);
        return { label: option.label, ...(option.description === undefined ? {} : { description: option.description }) };
      });
    }
    // Agent, session, signal, wait and presentation intents come only from the
    // host. A native process cannot turn a question into an approval request.
    return {
      id: item.id, question: item.question,
      ...(item.header === undefined ? {} : { header: item.header }),
      ...(options === undefined ? {} : { options }),
      ...(item.multi_select === undefined ? {} : { multiSelect: item.multi_select }),
    };
  });
}

/** Asks the owner of the current run on DSH's question card -> `{ answers }`; it rejects when the turn is stopped or the card is dismissed. */
export function createAsker({ ask, owner, lifetime }) {
  return async (input, signal) => {
    const current = owner();
    if (!current?.agent || !current.signal) throw new Error(NOT_RUNNING);
    signal = AbortSignal.any([lifetime, current.signal, ...(signal ? [signal] : [])]);
    signal.throwIfAborted();
    const request = {
      agent: current.agent, signal, wait: { callId: randomUUID() },
      questions: questionInput(input),
    };
    const answer = await ask(request);
    signal.throwIfAborted();
    // Preserve IDs, selected labels, custom text and explicit skips. An empty
    // or incomplete batch is never invented on cancellation or tool failure.
    return validateAnswers({ callId: request.wait.callId, questions: request.questions }, answer?.answers);
  };
}

/**
 * A question the harness asks with its own tool (OAR's `userQuestionOf`), on the same card, and the person's answer as OAR's `answerQuestion` takes it.
 * The card's ids are its own: Claude's are the questions themselves. DSH's card takes "(Recommended)" off the label it submits; OAR refuses a label that is not the option's own.
 */
export async function answerNativeQuestion(ask, prompt, signal) {
  const asked = new Map(prompt.questions.map((item, index) => [`q${index + 1}`, item]));
  let answers;
  try {
    ({ answers } = await ask({
      questions: prompt.questions.map(({ question, header, options, multiSelect }, index) => ({
        id: `q${index + 1}`, question, multi_select: multiSelect,
        ...(header === undefined ? {} : { header }), ...(options === undefined ? {} : { options }),
      })),
    }, signal));
  } catch (error) {
    return { kind: 'declined', ...(error?.code === 'ASK_CANCELLED' ? {} : { reason: error instanceof Error ? error.message : String(error) }) };
  }
  const given = answers.filter(({ selected, custom }) => selected.length || custom);
  if (!given.length) return { kind: 'declined' };
  return {
    kind: 'answered',
    answers: Object.fromEntries(given.map(({ id, selected, custom }) => {
      const item = asked.get(id);
      return [item.id, { selected: selected.map((label) => matchedOption(item, label).label), ...(custom ? { text: custom } : {}) }];
    })),
  };
}

export function createQuestionTool({ schema, ask, owner, lifetime }) {
  const questions = schema?.parameters?.properties?.questions;
  if (!questions || typeof ask !== 'function') return null;
  const asker = createAsker({ ask, owner, lifetime });
  return {
    name: QUESTION_TOOL, description: DESCRIPTION,
    inputSchema: { type: 'object', additionalProperties: false, required: ['questions'], properties: { questions } },
    annotations: { readOnlyHint: true, destructiveHint: false, openWorldHint: false },
    async handler(input, { signal }) { return JSON.stringify(await asker(input, signal)); },
  };
}
