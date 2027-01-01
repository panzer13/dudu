// Codex's own question tool, through the actual installed Codex in an isolated home and the card DSH shows; only the model and the person are scripted.
import assert from 'node:assert/strict';
import { mkdtemp, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { createNativeQuestions } from '../host/native-questions.mjs';
import { createSessionTools } from '../host/providers/cron-tools.mjs';
import { createCodexProvider } from '../host/providers/drivers/codex.mjs';
import { startMockModel } from './e2e/mock-model.mjs';

const OWN = 'request_user_input';
const question = {
  id: 'colour', question: 'Which colour?', header: 'Colour',
  options: [{ label: 'Red', description: 'Warm' }, { label: 'Blue', description: 'Cold' }],
};

test('Codex asks with its own tool: the card gets the question, the conversation keeps it with the answer, and a stop takes the card away', { timeout: 60000 }, async t => {
  const home = await realpath(await mkdtemp(join(tmpdir(), 'dudu-codex-questions-')));
  const model = await startMockModel();
  await writeFile(join(home, 'config.toml'), [
    'model_provider = "m"', 'model = "gpt-5.5"', '[model_providers.m]', 'name = "Test model"', `base_url = "${model.url}"`, 'env_key = "K"', 'wire_api = "responses"', 'supports_websockets = false',
  ].join('\n'));
  let listener: any;
  const cards = createNativeQuestions({ events: { on(_name: string, callback: any) { listener = callback; return () => {}; } } });
  const tools = createSessionTools({
    question: {
      schema: () => ({ parameters: { type: 'object', properties: { questions: { type: 'array', items: { type: 'object' } } } } }),
      ask: (request: any) => listener(request, () => new Promise(() => {})),
    },
  } as any);
  let handle: any;
  t.after(async () => {
    try { await handle?.close(); }
    finally {
      await tools.close();
      cards.close();
      await model.stop();
      await rm(home, { recursive: true, force: true });
    }
  });
  let shown = Promise.withResolvers<any>();
  cards.watch('a', undefined, () => { const [card] = cards.list('a'); if (card) shown.resolve(card); });
  const provider = createCodexProvider();
  const driver = provider.create({ installation: (await provider.probe()).installation, env: () => ({ CODEX_HOME: home, K: 'x' }) } as any);
  const turn = async (prompt: string, permission: string) => {
    shown = Promise.withResolvers<any>();
    const stop = new AbortController();
    const hostTools = await tools.forSession('a', 'codex', { agent: { id: 'a', session: { id: 'a' } }, signal: stop.signal });
    handle = await driver.start({ prompt, cwd: home, permission, signal: stop.signal, hostTools, previous: handle, resume: handle?.nativeSessionId, onTasks: () => {} } as any);
    const events = (async () => { const all: any[] = []; for await (const event of handle.events) all.push(event); return all; })();
    return { events, stop };
  };

  model.responseReplies = [{ calls: [{ name: OWN, arguments: { questions: [question] } }], say: 'Thanks.' }] as any;
  const first = await turn('Let me choose.', 'read-only');
  const card = await shown.promise;
  assert.deepEqual(card.questions, [{ id: 'q1', question: 'Which colour?', header: 'Colour', options: question.options, multiSelect: false }]);
  cards.answer('a', card.callId, [{ id: 'q1', selected: ['Blue'] }]);
  const events = await first.events;
  const call = events.find(event => event.type === 'tool-call');
  assert.equal(call.name, OWN);
  assert.equal(call.input.questions[0].question, 'Which colour?');
  assert.deepEqual(events.filter(event => event.type === 'tool-result').map(({ id, output, isError }) => ({ id, output: JSON.parse(output), isError })),
    [{ id: call.id, output: { answers: { colour: { answers: ['Blue'] } } }, isError: false }]);
  assert.equal(events.at(-1).ok, true);
  const offered = model.requests.find(request => request.tools.includes(OWN))!.tools;
  assert.ok(!JSON.stringify(offered).includes('ask_user_question') && !JSON.stringify(offered).includes('mcp__dudu'), 'one question tool, not two');

  const second = await turn('Let me choose again.', 'read-only');
  await shown.promise;
  second.stop.abort(new Error('stopped'));
  assert.equal((await second.events).at(-1).error.code, 'ABORTED');
  assert.deepEqual(cards.list('a'), [], 'a stopped question leaves no card');
});
