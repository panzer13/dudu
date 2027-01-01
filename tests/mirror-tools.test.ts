import assert from 'node:assert/strict';
import test from 'node:test';
import { createMirrorTool } from '../host/providers/mirror-tools.mjs';
import { CLAUDE_TOOLS } from '../host/providers/drivers/claude-tools.mjs';
import { CODEX_TOOLS } from '../host/providers/drivers/codex-tools.mjs';

test('mirror results store text once and present both compact and legacy tool records with their structured data', async () => {
  const output = '     7→actual file contents';
  const bridge = {
    driver: { name: 'Claude' },
    runOf: () => ({ waitTool: async () => ({ output, data: { exitCode: 3 } }) }),
  };
  const spec = CLAUDE_TOOLS.find((tool: any) => tool.name === 'Read');
  const read = createMirrorTool({ bridge, spec });
  const value = await read.execute({}, { agent: { id: 'one' } });
  const content = read.output.render({}, value);
  const meta = read.output.presentationMeta({}, value);
  assert.deepEqual(content, [{ type: 'text', text: output }]);
  assert.deepEqual(meta, { data: { exitCode: 3 } });
  const result = { content, meta, isError: false };
  assert.deepEqual(read.presentResult({ file_path: '/work/a.ts' }, result), {
    card: 'read', path: '/work/a.ts', offset: 7, lines: [{ number: 7, text: 'actual file contents' }], totalLines: 7,
  });
  assert.deepEqual(read.presentResult({ file_path: '/work/a.ts' }, { meta: { ...meta, output } }),
    read.presentResult({ file_path: '/work/a.ts' }, result), 'old metadata-only tool records remain readable');
  const shell = createMirrorTool({ bridge, spec: CODEX_TOOLS.find((tool: any) => tool.name === 'shell') });
  assert.deepEqual(shell.presentResult({}, { content, meta }), { card: 'terminal', output, exitCode: 3 });
  assert.equal(read.presentResult({}, { content, meta, isError: true }), undefined);
  assert.deepEqual(read.output.presentationMeta({}, { output }), {});
});

// Claude Code changes one task at a time and names it by its number; DSH's to-do panel takes the whole list from `todo/write`.
test('Claude\'s task tools write DSH\'s to-do list, and go on with it after a restart', async () => {
  const results: any[] = [];
  const bridgeOf = (run: any) => ({ driver: { name: 'Claude' }, runOf: () => ({ ...run, waitTool: async () => results.shift() }) });
  const events: any[] = [];
  const open = () => ({ append: (type: string, data: any) => { events.push({ type, data }); }, snapshotEvents: () => [...events] });
  let call = 0;
  const use = async (session: any, run: any, name: string, args: any, outcome: any) => {
    const id = `call-${++call}`;
    events.push({ type: 'assistant/message', data: { message: { content: [{ type: 'tool-call', id, name, arguments: JSON.stringify(args) }], source: { replayState: { nativeSessionId: run.nativeSessionId } } } } });
    results.push(outcome);
    const tool = createMirrorTool({ bridge: bridgeOf(run), spec: CLAUDE_TOOLS.find((entry: any) => entry.name === name) });
    await tool.execute(args, { agent: { id: 's', session } }).catch(() => {});
    events.push({ type: 'tool/result', data: { message: { toolCallId: id, isError: outcome.isError === true, content: [{ type: 'text', text: outcome.output }] } } });
  };
  const list = () => events.filter((event) => event.type === 'todo/write').at(-1)?.data.todos.map((todo: any) => `${todo.content}:${todo.status}`);
  const created = (id: number) => ({ output: `Task #${id} created successfully: …` });
  const updated = (id: number) => ({ output: `Updated task #${id} status` });

  const first = { nativeSessionId: 'native-1' };
  let session: any = open();
  await use(session, first, 'TaskCreate', { subject: 'Read' }, created(1));
  await use(session, first, 'TaskCreate', { subject: 'Write' }, created(2));
  await use(session, first, 'TaskCreate', { subject: 'Write' }, created(3));
  await use(session, first, 'TaskUpdate', { taskId: '1', status: 'completed' }, updated(1));
  assert.deepEqual(list(), ['Read:completed', 'Write:pending', 'Write (2):pending'], 'DSH tells rows apart by their words');
  const writes = events.filter((event) => event.type === 'todo/write').length;
  await use(session, first, 'TaskUpdate', { taskId: '9', status: 'completed' }, { output: 'Task not found', isError: true });
  assert.equal(events.filter((event) => event.type === 'todo/write').length, writes, 'a call that failed changes nothing');

  // DSH was restarted: the same native session, and nothing in memory.
  session = open();
  events.push({ type: 'turn/start', data: {} });
  const second = { nativeSessionId: 'native-1' };
  await use(session, second, 'TaskUpdate', { taskId: '3', status: 'deleted' }, updated(3));
  await use(session, second, 'TaskUpdate', { taskId: '2', status: 'completed' }, updated(2));
  assert.deepEqual(list(), ['Read:completed', 'Write:completed']);

  // A new turn after everything was done begins another list; so does another native session.
  events.push({ type: 'turn/start', data: {} });
  await use(session, { nativeSessionId: 'native-1' }, 'TaskCreate', { subject: 'Next' }, created(4));
  assert.deepEqual(list(), ['Next:pending']);
  await use(session, { nativeSessionId: 'native-2' }, 'TaskCreate', { subject: 'Other' }, created(1));
  assert.deepEqual(list(), ['Other:pending']);
});
