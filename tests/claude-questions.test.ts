// Claude's own question tool, through the actual installed Claude CLI in an isolated home and the card DSH shows; only the model and the person are scripted.
import assert from 'node:assert/strict';
import { mkdir, mkdtemp, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { claudeRuntime } from '@dudu/oar-adapter';
import { createNativeQuestions } from '../host/native-questions.mjs';
import { createSessionTools } from '../host/providers/cron-tools.mjs';
import { createClaudeProvider } from '../host/providers/drivers/claude.mjs';
import { startMockModel } from './e2e/mock-model.mjs';

const OWN = 'AskUserQuestion';
const OURS = 'mcp__dudu__ask_user_question';
const question = {
  question: 'Which colour?', header: 'Colour', multiSelect: false,
  options: [{ label: 'Red', description: 'Warm' }, { label: 'Blue (Recommended)', description: 'Cold' }],
};

test('Claude asks with its own tool: the card gets the question, the answer goes back into the call, a stop takes the card away, and a read-only session keeps the host\'s tool', { timeout: 60000 }, async t => {
  const home = await mkdtemp(join(tmpdir(), 'dudu-claude-questions-'));
  const model = await startMockModel();
  let listener: any;
  const cards = createNativeQuestions({ events: { on(_name: string, callback: any) { listener = callback; return () => {}; } } });
  const tools = createSessionTools({
    question: {
      schema: () => ({ parameters: { type: 'object', properties: { questions: { type: 'array', items: { type: 'object' } } } } }),
      ask: (request: any) => listener(request, () => new Promise(() => {})),
    },
  });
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
  const driver = createClaudeProvider().create({
    installation: await claudeRuntime.installation() as any,
    env: () => ({
      HOME: home, ANTHROPIC_API_KEY: 'dudu-e2e-key', ANTHROPIC_BASE_URL: model.url.replace(/\/v1$/, ''),
      CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: '1', DISABLE_TELEMETRY: '1', ENABLE_TOOL_SEARCH: 'false',
    }),
  } as any);
  const turn = async (prompt: string, permission: string) => {
    shown = Promise.withResolvers<any>();
    const stop = new AbortController();
    const hostTools = await tools.forSession('a', 'claude', { agent: { id: 'a', session: { id: 'a' } }, signal: stop.signal });
    handle = await driver.start({ prompt, cwd: home, model: 'sonnet', permission, signal: stop.signal, hostTools, previous: handle, resume: handle?.nativeSessionId, onTasks: () => {} } as any);
    const events = (async () => { const all: any[] = []; for await (const event of handle.events) all.push(event); return all; })();
    return { events, stop };
  };
  const asks = { calls: [{ name: OWN, arguments: { questions: [question] } }], say: 'Thanks.' };

  model.anthropicReplies = [asks];
  const first = await turn('Let me choose.', 'danger-full-access');
  const card = await shown.promise;
  assert.deepEqual(card.questions, [{ id: 'q1', question: 'Which colour?', header: 'Colour', options: question.options, multiSelect: false }]);
  cards.answer('a', card.callId, [{ id: 'q1', selected: ['Blue'] }]); // DSH's own card submits the label without "(Recommended)"
  const events = await first.events;
  assert.deepEqual(events.filter(event => event.type === 'tool-call').map(event => event.name), [OWN]);
  const result = events.find(event => event.type === 'tool-result');
  assert.equal(result.isError, false);
  assert.match(result.output, /Which colour\?.*Blue \(Recommended\)/s);
  assert.equal(events.at(-1).ok, true);
  const offered = model.requests.find(request => request.tools.includes(OWN))!.tools;
  assert.ok(!offered.includes(OURS), 'one question tool, not two');

  const second = await turn('Let me choose again.', 'danger-full-access');
  await shown.promise;
  second.stop.abort(new Error('stopped'));
  assert.equal((await second.events).at(-1).error.code, 'ABORTED');
  assert.deepEqual(cards.list('a'), [], 'a stopped question leaves no card');

  model.requests.length = 0;
  model.anthropicReplies = [{ say: 'Read only.' }];
  const third = await turn('Look around.', 'read-only');
  assert.equal((await third.events).at(-1).ok, true);
  const readOnly = model.requests.find(request => request.tools.includes('Read'))!.tools;
  assert.ok(readOnly.includes(OURS) && !readOnly.includes(OWN));
});

// 0.7.0 routed what Claude asks to OAR, which refused it: its own safety checks stopped commands in full access (owner, 2026-12-29: 「完全权限是什么意思？？」).
test('full access: a command Claude would ask about runs, one the person\'s own ask rule names does not, and neither does it without full access', { timeout: 60000 }, async t => {
  const home = await realpath(await mkdtemp(join(tmpdir(), 'dudu-claude-access-')));
  const model = await startMockModel();
  let handle: any;
  t.after(async () => {
    try { await handle?.close(); }
    finally { await model.stop(); await rm(home, { recursive: true, force: true }); }
  });
  await mkdir(join(home, '.claude'));
  await writeFile(join(home, '.claude/settings.json'), JSON.stringify({ permissions: { allow: ['Bash'], ask: ['Bash(mkdir asked)'] } }));
  const driver = createClaudeProvider().create({
    installation: await claudeRuntime.installation() as any,
    env: () => ({
      HOME: home, SHELL: '/bin/zsh', ANTHROPIC_API_KEY: 'dudu-e2e-key', ANTHROPIC_BASE_URL: model.url.replace(/\/v1$/, ''),
      CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: '1', DISABLE_TELEMETRY: '1', ENABLE_TOOL_SEARCH: 'false',
    }),
  } as any);
  const run = async (command: string, permission: string) => {
    model.anthropicReplies = [{ calls: [{ name: 'Bash', arguments: { command, description: 'x' } }], say: 'Done.' }];
    const hostTools = { ask: async () => null, askTool: OURS }; // as every conversation has it
    handle = await driver.start({ prompt: 'Go.', cwd: home, model: 'sonnet', permission, hostTools, previous: handle, resume: handle?.nativeSessionId, signal: new AbortController().signal, onTasks: () => {} } as any);
    const events: any[] = [];
    for await (const event of handle.events) events.push(event);
    assert.equal(events.at(-1).ok, true);
    return events.find(event => event.type === 'tool-result');
  };
  const checked = 'O=$PWD/q; mkdir -p $O; touch $O/x; rm -f $O/*; echo "left: $(ls $O)"';
  const ran = await run(checked, 'danger-full-access');
  assert.deepEqual([ran.isError, ran.output.trim()], [false, 'left:']);
  assert.equal((await run('mkdir asked', 'danger-full-access')).isError, true);
  assert.equal((await run(checked, 'workspace-write')).isError, true);
});
