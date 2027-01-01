import assert from 'node:assert/strict';
import { test } from 'node:test';
import { appendFile, mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { DatabaseSync } from 'node:sqlite';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import {
  readAntigravityBackgroundTasks,
  readAntigravityTaskOutput,
  withAntigravityActivity,
} from '../host/providers/drivers/antigravity-activity.mjs';
import { commandLeaders, leaderOf, parseProcessDetails } from '../host/providers/drivers/antigravity-commands.mjs';
import { UniversalNormalizer } from '../host/providers/drivers/universal.mjs';
import { fallbackSpecOf, toolSpecs } from '../host/providers/drivers/universal-tools.mjs';
import { createHarnessJobs } from '../host/providers/jobs.mjs';
import { startOarRun } from '../host/providers/oar.mjs';
import { OarResident } from '../host/providers/oar-resident.mjs';
import { createHarnessTeams } from '../host/providers/teams.mjs';

const flush = () => new Promise<void>((resolve) => setImmediate(resolve));

// Protobuf wire encoders matching tests/native-antigravity.test.ts
const varint = (value: number) => {
  const out: number[] = [];
  for (; value > 127; value = Math.floor(value / 128)) out.push((value % 128) | 128);
  out.push(value);
  return Buffer.from(out);
};
const num = (field: number, value: number) => Buffer.concat([varint(field * 8), varint(value)]);
const bytes = (field: number, value: Buffer | string) => {
  const body = typeof value === 'string' ? Buffer.from(value) : value;
  return Buffer.concat([varint(field * 8 + 2), varint(body.length), body]);
};
const message = (...fields: Buffer[]) => Buffer.concat(fields);

const STEPS_SCHEMA = 'create table steps (idx integer primary key, step_type integer not null default 0, status integer not null default 0, has_subtrajectory numeric not null default false, metadata blob, error_details blob, permissions blob, task_details blob, render_info blob, step_payload blob, step_format integer not null default 0)';
const GEN_META_SCHEMA = 'create table gen_metadata (idx integer primary key, data blob, size integer not null default 0)';
const SUMMARIES_SCHEMA = 'create table conversation_summaries (conversation_id text primary key, title text not null default "", step_count integer not null default 0, status text not null default "", agent_name text not null default "", parent_conversation_id text not null default "", not_fully_idle integer not null default 0, killed integer not null default 0)';

const taskDetailsBlob = ({ taskId, logUri = '', initialOutput = '', command = '', summary = '' }: Record<string, string>) =>
  message(
    ...(taskId ? [bytes(1, taskId)] : []),
    ...(logUri ? [bytes(2, logUri)] : []),
    ...(initialOutput ? [bytes(3, initialOutput)] : []),
    ...(command ? [bytes(4, command)] : []),
    ...(summary ? [bytes(7, summary)] : []),
  );

const toolResultPayload = ({ callId, name, args = {}, output = '' }: { callId: string; name: string; args?: unknown; output?: string }) =>
  message(
    num(1, 132), num(4, 3),
    bytes(5, message(bytes(4, message(bytes(1, callId), bytes(2, name), bytes(3, JSON.stringify(args)))))),
    bytes(140, message(bytes(2, message(bytes(1, output))))),
  );

const interAgentPayload = (prompt: string) =>
  message(num(1, 101), num(4, 3), bytes(114, message(bytes(2, message(bytes(10, message(bytes(1, prompt))))))));

const answerPayload = ({ reasoning = '', words = '', calls = [] as { id: string; name: string; args: unknown }[] }) =>
  message(
    num(1, 15), num(4, 3),
    bytes(20, message(
      ...(words ? [bytes(1, words)] : []),
      ...(reasoning ? [bytes(3, reasoning)] : []),
      ...calls.map((c) => bytes(7, message(bytes(1, c.id), bytes(2, c.name), bytes(3, JSON.stringify(c.args))))),
    )),
  );

const errorStepPayload = (shortMsg: string) =>
  message(num(1, 17), num(4, 3), bytes(24, message(bytes(3, message(bytes(1, shortMsg))))));

const genMetadataBlob = ({ input = 0, output = 0, cacheRead = 0, reasoning = 0 }) =>
  message(bytes(1, message(bytes(4, message(
    ...(input ? [num(2, input)] : []),
    ...(output ? [num(3, output)] : []),
    ...(cacheRead ? [num(5, cacheRead)] : []),
    ...(reasoning ? [num(10, reasoning)] : []),
  )))));

const PARENT_ID = '11111111-1111-4111-8111-111111111111';
const CHILD_A = '22222222-2222-4222-8222-222222222222';
const CHILD_B = '33333333-3333-4333-8333-333333333333';

async function setupRoot(t: any) {
  const geminiHome = await mkdtemp(join(tmpdir(), 'dudu-agy-activity-'));
  t.after(() => rm(geminiHome, { recursive: true, force: true }));
  const dataRoot = join(geminiHome, 'antigravity-cli');
  const convDir = join(dataRoot, 'conversations');
  await mkdir(convDir, { recursive: true });
  return { geminiHome, dataRoot, convDir };
}

function createConvDb(file: string) {
  const db = new DatabaseSync(file);
  db.exec('pragma journal_mode = wal');
  db.exec(STEPS_SCHEMA);
  db.exec(GEN_META_SCHEMA);
  return db;
}

function fakeBaseSession(id: string) {
  const observers = new Set<(record: any) => void>();
  const history: any[] = [];
  let seq = 0;
  let disposed = 0;
  const emit = (record: any) => {
    const full = { sessionId: id, agentPath: [], ...record, seq: ++seq };
    history.push(full);
    for (const observer of [...observers]) observer(full);
  };
  const session = {
    id,
    records: () => history,
    rawEvents(observer: (record: any) => void, cursor?: { afterSeq?: number }) {
      if (cursor && typeof cursor.afterSeq === 'number') {
        for (const item of history) if (item.seq > cursor.afterSeq) observer(item);
      }
      observers.add(observer);
      return () => { observers.delete(observer); };
    },
    status: () => ({ value: { kind: 'idle' } }),
    prompt: async () => ({ kind: 'accepted' }),
    deliver: async (text: string, options: any) => {
      emit({ kind: 'frame', body: { events: [{ kind: 'turn_active' }, { kind: 'user_message', input: text, inputId: options?.inputId }] } });
      return { landed: 'prompted', result: { kind: 'accepted' } };
    },
    abort: async () => ({ kind: 'accepted' }),
    dispose: async () => {
      disposed++;
      emit({ kind: 'request', direction: 'toRuntime', body: { kind: 'dispose' } });
      emit({ kind: 'response', body: { kind: 'exited', code: 0 } });
    },
  };
  return { session, emit, get disposed() { return disposed; } };
}

function fakeJobRegistry() {
  const jobs = new Map<string, any>();
  let nextId = 0;
  return {
    jobs,
    start({ owner, kind, label, toolCall, run }: any) {
      const id = `job-${++nextId}`;
      const record: any = { id, owner, kind, label, toolCall, status: 'running', output: '', gaps: 0, detail: undefined };
      const handle = {
        append(chunk: string, opts?: { gapBefore?: boolean }) {
          if (opts?.gapBefore) record.gaps++;
          record.output += chunk;
        },
      };
      const runner = run(handle);
      record.cancel = runner.cancel;
      void runner.done.then((outcome: any) => {
        record.status = outcome.status;
        record.detail = outcome.detail;
      });
      jobs.set(id, record);
      return id;
    },
    get(id: string) { return jobs.get(id); },
    wait() { return new Promise(() => {}); },
    // Matches DSH JobRegistry.killJob: invoke producer cancel synchronously before changing job state.
    kill(id: string) {
      const job = jobs.get(id);
      if (!job || !['running', 'stopping'].includes(job.status)) return 'already-finished';
      job.cancel();
      job.status = 'stopping';
      return 'requested';
    },
  };
}

function fakeTeamHost() {
  const adapters = new Map<string, any>();
  const agents = new Map<string, any>();
  const sessions = new Map<string, any>();
  const openings: any[] = [];
  function makeSession(id: string) {
    const events: any[] = [];
    const value = {
      id, header: { cwd: '/work', createdAt: 1 }, seq: 0, events,
      snapshotEvents: (from = 0) => events.slice(from),
      append(type: string, data: any) { events.push({ type, data, seq: value.seq++ }); },
    };
    sessions.set(id, value);
    return value;
  }
  const host: any = {
    sessions, openings,
    llm: {
      registerAdapter(routes: string[], adapter: any) {
        routes.forEach((route) => adapters.set(route, adapter));
        return () => routes.forEach((route) => adapters.delete(route));
      },
    },
    eventsOf: async (id: string) => sessions.get(id)?.snapshotEvents(),
    flushSession: async () => {},
    tokenUsageOf(s: any) {
      const totals = { uncachedInputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0, reasoningTokens: 0 };
      for (const event of s.events) {
        const usage = event.type === 'assistant/message' && event.data.usage;
        if (!usage) continue;
        totals.uncachedInputTokens += usage.inputTokens ?? 0;
        totals.outputTokens += usage.outputTokens ?? 0;
        totals.cacheReadTokens += usage.cacheReadTokens ?? 0;
        totals.cacheWriteTokens += usage.cacheWriteTokens ?? 0;
        totals.reasoningTokens += usage.reasoningTokens ?? 0;
      }
      return totals;
    },
  };
  async function open(options: any) {
    openings.push(options);
    const id = options.sessionId ?? options.resumeSessionId;
    const s = sessions.get(id) ?? makeSession(id);
    let pending = Promise.resolve();
    const tools = new Map();
    const agent = {
      id, session: s, options: options.agentOptions,
      ctx: {
        tools: {
          register(definition: any) {
            tools.set(definition.name, definition);
            return () => tools.delete(definition.name);
          },
        },
      },
      followup(prompt: any) {
        pending = pending.then(async () => {
          const turn = s.events.filter((event: any) => event.type === 'turn/start').length + 1;
          s.append('turn/start', { turn });
          s.append('user/message', prompt);
          const messages: any[] = [prompt];
          let step = 0;
          let reason: any;
          for (;;) {
            step++;
            const chunks: any[] = [];
            for await (const chunk of adapters.get(options.agentOptions.provider).stream({ sessionId: id, messages })) {
              chunks.push(chunk);
            }
            const finish = chunks.at(-1);
            reason = finish.reason;
            const usage = chunks.filter((c) => c.type === 'usage').reduce((acc, c) => ({
              inputTokens: acc.inputTokens + (c.usage.inputTokens ?? 0),
              outputTokens: acc.outputTokens + (c.usage.outputTokens ?? 0),
              cacheReadTokens: acc.cacheReadTokens + (c.usage.cacheReadTokens ?? 0),
              cacheWriteTokens: acc.cacheWriteTokens + (c.usage.cacheWriteTokens ?? 0),
              reasoningTokens: acc.reasoningTokens + (c.usage.reasoningTokens ?? 0),
            }), { inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0, reasoningTokens: 0 });
            const toolCalls = chunks
              .filter((c) => c.type === 'block-end' && c.block?.type === 'tool-call')
              .map((c) => ({ id: c.block.id, name: c.block.name, input: JSON.parse(c.block.arguments) }));
            const assistantMsg = {
              role: 'assistant',
              source: { kind: 'model', provider: options.agentOptions.provider, replayState: finish.replayState },
              content: toolCalls.map((c) => ({ type: 'tool-call', id: c.id, name: c.name, input: c.input })),
            };
            s.append('assistant/message', {
              turn, step, usage,
              text: chunks.filter((c) => c.type === 'text-delta').map((c) => c.text).join(''),
              reasoning: chunks.filter((c) => c.type === 'reasoning-delta').map((c) => c.text).join(''),
              toolCalls,
            });
            messages.push(assistantMsg);
            if (reason.kind !== 'tool-calls') break;
            for (const call of toolCalls) {
              const def = tools.get(call.name);
              const out = def ? await def.execute(call.input, { agent, callId: call.id }) : { output: '' };
              s.append('tool/result', { turn, step, callId: call.id, name: call.name, result: out });
              messages.push({ role: 'tool', content: [{ type: 'tool-result', toolCallId: call.id, output: out }] });
            }
          }
          s.append('turn/end', { turn, reason });
        });
      },
      whenIdle: () => pending,
      cancel() {},
    };
    agents.set(id, agent);
    return { agent, dispose: async () => { agents.delete(id); } };
  }
  host.agents = { get: (id: string) => agents.get(id), create: open, resume: open };
  return { host, parent: { id: 'parent', session: makeSession('parent'), options: {} } };
}

test('background commands project to DSH jobs with live log tailing, exit-code status and safe stop refusal', async (t) => {
  const { geminiHome, dataRoot, convDir } = await setupRoot(t);
  const parentDbPath = join(convDir, `${PARENT_ID}.db`);
  const tasksDir = join(dataRoot, 'brain', PARENT_ID, '.system_generated', 'tasks');
  await mkdir(tasksDir, { recursive: true });
  const log1 = join(tasksDir, 'task-1.log');
  const log2 = join(tasksDir, 'task-2.log');
  const log3 = join(tasksDir, 'task-3.log');
  const db = createConvDb(parentDbPath);
  t.after(() => db.close());

  const insert = db.prepare('insert into steps (idx, step_type, status, error_details, task_details, step_payload) values (?, 132, ?, ?, ?, ?)');
  // Pre-existing settled command that must NOT replay on resume.
  insert.run(0, 3, null, taskDetailsBlob({ taskId: `${PARENT_ID}/task-0`, command: 'echo old', summary: 'Old task' }), toolResultPayload({ callId: 'c0', name: 'run_command', output: 'Command exited with code 0.' }));

  const base = fakeBaseSession(PARENT_ID);
  const runtime = withAntigravityActivity({ session: async () => base.session }, { pollMs: 60_000 });
  const session = await runtime.session({}, { resume: PARENT_ID, env: { GEMINI_HOME: geminiHome } });
  const registry = fakeJobRegistry();
  const jobs = createHarnessJobs({ host: { jobs: () => registry }, route: 'antigravity' });
  const agent = { id: 'dsh-parent' };
  const resident = new OarResident(session, { onTasks: jobs.observe(agent) });
  t.after(() => resident.close());

  await resident.refresh();
  assert.equal(registry.jobs.size, 0, 'pre-existing settled background task is seeded, not replayed on resume');

  // Start three live commands: one completes, one exits non-zero (status=3!), one is canceled (status=6).
  insert.run(
    1, 2, null,
    taskDetailsBlob({ taskId: `${PARENT_ID}/task-1`, logUri: pathToFileURL(log1).href, initialOutput: 'boot\n', command: 'sleep 10', summary: 'Sleep demo' }),
    toolResultPayload({ callId: 'c1', name: 'run_command' }),
  );
  insert.run(
    2, 2, null,
    taskDetailsBlob({ taskId: `${PARENT_ID}/task-2`, logUri: pathToFileURL(log2).href, command: 'exit 137', summary: 'Failing cmd' }),
    toolResultPayload({ callId: 'c2', name: 'run_command' }),
  );
  insert.run(
    3, 2, null,
    taskDetailsBlob({ taskId: `${PARENT_ID}/task-3`, logUri: pathToFileURL(log3).href, command: 'daemon', summary: 'Canceled daemon' }),
    toolResultPayload({ callId: 'c3', name: 'run_command' }),
  );

  await resident.refresh();
  assert.equal(registry.jobs.size, 3);
  const [j1, j2, j3] = [...registry.jobs.values()];
  assert.equal(j1.kind, 'shell');
  assert.equal(j1.label, 'Sleep demo');
  assert.deepEqual(j1.toolCall, { callId: 'c1', rootCallId: 'c1' });
  assert.equal(j1.output, 'boot\n', 'uses task_details initialOutput before log file exists');
  assert.equal(resident.backgroundActive, true);

  // Stopping a single Antigravity job must fail synchronously without changing live status.
  assert.throws(() => registry.kill(j1.id), /does not support stopping an individual background task/);
  assert.equal(j1.status, 'running', 'refused stop must leave the running job active');

  // Stream incremental log bytes from task-1.log (sharing the initial prefix).
  await writeFile(log1, 'boot\nline 1\n');
  await resident.refresh();
  assert.equal(j1.output, 'boot\nline 1\n');
  await appendFile(log1, 'line 2\n');
  await resident.refresh();
  assert.equal(j1.output, 'boot\nline 1\nline 2\n');

  // Settle all three with distinct terminal outcomes.
  const update = db.prepare('update steps set status = ?, step_payload = ? where idx = ?');
  update.run(3, toolResultPayload({ callId: 'c1', name: 'run_command', output: 'Duration: 5s\nCommand exited with code 0.\n' }), 1);
  update.run(3, toolResultPayload({ callId: 'c2', name: 'run_command', output: 'Duration: 2s\nCommand exited with code 137.\n' }), 2);
  update.run(6, toolResultPayload({ callId: 'c3', name: 'run_command', output: '' }), 3);
  await appendFile(log1, 'done\n');

  await resident.refresh();
  await flush();
  assert.equal(j1.status, 'completed');
  assert.equal(j1.output, 'boot\nline 1\nline 2\ndone\n');
  assert.equal(j2.status, 'failed');
  assert.equal(j2.detail, 'Command exited with code 137');
  assert.equal(j3.status, 'killed');
  assert.equal(resident.backgroundActive, false);
});

test('taskOutput slices large logs cleanly at a UTF-8 boundary and degrades safely on bad URIs', async (t) => {
  const { dataRoot } = await setupRoot(t);
  const log = join(dataRoot, 'brain', PARENT_ID, '.system_generated', 'tasks', 'big.log');
  await mkdir(join(dataRoot, 'brain', PARENT_ID, '.system_generated', 'tasks'), { recursive: true });
  // 300 KiB of 3-byte UTF-8 characters so the 256 KiB tail lands mid-codepoint.
  const payload = '测'.repeat(102_400);
  await writeFile(log, payload);
  const result = await readAntigravityTaskOutput({ logPath: log });
  assert.equal(result.total, Buffer.byteLength(payload));
  assert.ok(Buffer.byteLength(result.text) <= 256 * 1024);
  assert.equal(result.text.includes('\ufffd'), false, 'tail slice never splits a multi-byte UTF-8 character');

  // Outside-root log URI is rejected and returns no path.
  const dbPath = join(dataRoot, 'conversations', `${PARENT_ID}.db`);
  const db = createConvDb(dbPath);
  t.after(() => db.close());
  db.prepare('insert into steps (idx, step_type, status, task_details, step_payload) values (0, 132, 2, ?, ?)')
    .run(taskDetailsBlob({ taskId: 'escape', logUri: 'file:///etc/passwd', summary: 'x' }), toolResultPayload({ callId: 'c', name: 'run_command' }));
  const parsed = readAntigravityBackgroundTasks(dbPath, { dataRoot });
  assert.equal(parsed[0].logPath, undefined);
});

test('subagents stream transcript, out-of-order tools, exact usage, revival and error steps into DSH teams', async (t) => {
  const { geminiHome, dataRoot, convDir } = await setupRoot(t);
  const subDir = join(dataRoot, 'brain', PARENT_ID, '.system_generated', 'subagents');
  const msgDir = join(dataRoot, 'brain', PARENT_ID, '.system_generated', 'messages');
  await mkdir(subDir, { recursive: true });
  await mkdir(msgDir, { recursive: true });

  const parentDb = createConvDb(join(convDir, `${PARENT_ID}.db`));
  const childADb = createConvDb(join(convDir, `${CHILD_A}.db`));
  const childBDb = createConvDb(join(convDir, `${CHILD_B}.db`));
  const sumDb = new DatabaseSync(join(dataRoot, 'conversation_summaries.db'));
  sumDb.exec(SUMMARIES_SCHEMA);
  t.after(() => { parentDb.close(); childADb.close(); childBDb.close(); sumDb.close(); });

  // Spawn record in parent DB + descriptor + summary for CHILD_A
  parentDb.prepare('insert into steps (idx, step_type, status, step_payload) values (1, 132, 3, ?)').run(
    toolResultPayload({
      callId: 'spawn-a', name: 'invoke_subagent',
      args: { TypeName: 'research', Role: 'Code Reviewer', Prompt: 'Inspect parser.ts' },
      output: `Created the following subagent:\n{"conversationId":"${CHILD_A}"}`,
    }),
  );
  await writeFile(join(subDir, `${CHILD_A}.json`), JSON.stringify({
    conversationId: CHILD_A,
    subagentDescriptor: { typeName: 'research', role: 'Code Reviewer' },
    state: 'SUBAGENT_STATE_ALIVE',
  }));
  sumDb.prepare('insert into conversation_summaries (conversation_id, status, parent_conversation_id, not_fully_idle, killed, step_count, agent_name) values (?, ?, ?, 1, 0, 2, ?)')
    .run(CHILD_A, 'CASCADE_RUN_STATUS_RUNNING', PARENT_ID, 'research');

  // Child A starts with prompt + reasoning + two parallel tool calls where idx=3 finishes before idx=2!
  const insA = childADb.prepare('insert into steps (idx, step_type, status, error_details, step_payload) values (?, ?, ?, ?, ?)');
  insA.run(0, 101, 3, null, interAgentPayload('Inspect parser.ts'));
  insA.run(1, 15, 3, null, answerPayload({
    reasoning: 'Checking two files.',
    words: 'Reading files.',
    calls: [
      { id: 't1', name: 'run_command', args: { CommandLine: 'slow-check' } },
      { id: 't2', name: 'read_file', args: { Path: '/work/parser.ts' } },
    ],
  }));
  insA.run(2, 132, 2, null, toolResultPayload({ callId: 't1', name: 'run_command', output: '' })); // still running!
  insA.run(3, 132, 3, null, toolResultPayload({ callId: 't2', name: 'read_file', output: 'export const x = 1;' })); // finished first!
  childADb.prepare('insert into gen_metadata (idx, data, size) values (0, ?, 1)').run(genMetadataBlob({ input: 1000, output: 200, cacheRead: 4000, reasoning: 80 }));

  const base = fakeBaseSession(PARENT_ID);
  let capturedOptions: any;
  const runtime = withAntigravityActivity({
    session: async (_inst: any, opts: any) => { capturedOptions = opts; return base.session; },
  }, { pollMs: 60_000 });
  const session = await runtime.session({}, { env: { GEMINI_HOME: geminiHome }, observedSubagents: [] });
  assert.equal('observedSubagents' in capturedOptions, false, 'wrapper strips observedSubagents before forwarding to base OAR runtime');

  const { host, parent } = fakeTeamHost();
  const driver = {
    id: 'antigravity',
    tools: toolSpecs('antigravity'),
    fallbackTool: fallbackSpecOf('antigravity'),
    normalizer: () => new UniversalNormalizer({ id: 'antigravity', name: 'Antigravity', login: '' }),
  };
  const teams = createHarnessTeams({ host, driver, log: { warn(msg: string) { assert.fail(msg); } } });
  const team = teams.observe(parent);
  const resident = new OarResident(session, { team });
  t.after(async () => { await resident.close(); await teams.close(); });

  await resident.refresh();
  await team.checkpoint();
  assert.equal(resident.hasChildren, true);
  const catalog = parent.session.events.find((e: any) => e.type === 'subagent/catalog');
  assert.equal(catalog?.data.label, 'Code Reviewer');
  const dshChildId = catalog.data.childId;
  const task = () => parent.session.events.findLast((e: any) => e.type === 'team/task')?.data.task;
  assert.equal(task().status, 'in_progress');

  // Now slow tool idx=2 finishes, child writes final text, and settles.
  childADb.prepare('update steps set status = 3, step_payload = ? where idx = 2')
    .run(toolResultPayload({ callId: 't1', name: 'run_command', output: 'Command exited with code 0.\nok' }));
  insA.run(4, 15, 3, null, answerPayload({ words: 'All clear.' }));
  childADb.prepare('insert into gen_metadata (idx, data, size) values (1, ?, 1)').run(genMetadataBlob({ input: 500, output: 100, cacheRead: 5000, reasoning: 40 }));
  sumDb.prepare('update conversation_summaries set status = ?, not_fully_idle = 0, step_count = 5 where conversation_id = ?')
    .run('CASCADE_RUN_STATUS_IDLE', CHILD_A);
  await writeFile(join(msgDir, 'm1.json'), JSON.stringify({ sender: CHILD_A, timestamp: '2026-12-14T12:00:00Z', content: 'Review complete.' }));

  await resident.refresh();
  await team.checkpoint();
  await host.agents.get(dshChildId).whenIdle();
  assert.equal(resident.hasChildren, false);
  assert.equal(task().status, 'completed');
  assert.equal(task().description, 'Review complete.');

  // Verify exact disjoint token accounting (1000+500 uncached, 4000+5000 cacheRead, 200+100 output, 80+40 reasoning).
  const childSession = host.sessions.get(dshChildId);
  assert.deepEqual(host.tokenUsageOf(childSession), {
    uncachedInputTokens: 1500, outputTokens: 300, cacheReadTokens: 9000, cacheWriteTokens: 0, reasoningTokens: 120,
  });
  const firstPrompt = childSession.events.find((e: any) => e.type === 'user/message');
  assert.equal(firstPrompt.data.content[0].text, 'Inspect parser.ts');
  const toolResults = childSession.events.filter((e: any) => e.type === 'tool/result');
  assert.deepEqual(toolResults.map((e: any) => e.data.callId), ['t1', 't2'], 'both out-of-order parallel tool calls settle cleanly');
  assert.equal(childSession.events.filter((e: any) => e.type === 'assistant/message').map((e: any) => e.data.reasoning).join(''), 'Checking two files.');
  assert.equal(childSession.events.filter((e: any) => e.type === 'assistant/message').map((e: any) => e.data.text).join(''), 'Reading files.All clear.');

  // Revive CHILD_A via follow-up message -> must reuse the same DSH child and charge only delta tokens.
  insA.run(5, 101, 3, null, interAgentPayload('Also check lexer.ts'));
  insA.run(6, 15, 3, null, answerPayload({ words: 'Lexer is clean.' }));
  childADb.prepare('insert into gen_metadata (idx, data, size) values (2, ?, 1)').run(genMetadataBlob({ input: 200, output: 50, cacheRead: 6000, reasoning: 10 }));
  sumDb.prepare('update conversation_summaries set step_count = 7 where conversation_id = ?').run(CHILD_A);
  await writeFile(join(msgDir, 'm2.json'), JSON.stringify({ sender: CHILD_A, timestamp: '2026-12-14T12:01:00Z', content: 'Lexer review done.' }));

  await resident.refresh();
  await team.checkpoint();
  await host.agents.get(dshChildId).whenIdle();
  assert.equal(parent.session.events.filter((e: any) => e.type === 'subagent/catalog').length, 1, 'revival never duplicates catalog entry');
  assert.deepEqual(host.tokenUsageOf(childSession), {
    uncachedInputTokens: 1700, outputTokens: 350, cacheReadTokens: 15000, cacheWriteTokens: 0, reasoningTokens: 130,
  });

  // CHILD_B hits an error step (step_type = 17) -> must settle as failed (team/task pending with error detail).
  await writeFile(join(subDir, `${CHILD_B}.json`), JSON.stringify({
    conversationId: CHILD_B,
    subagentDescriptor: { typeName: 'research', role: 'Quota Tester' },
    state: 'SUBAGENT_STATE_ALIVE',
  }));
  const insB = childBDb.prepare('insert into steps (idx, step_type, status, error_details, step_payload) values (?, ?, ?, ?, ?)');
  insB.run(0, 101, 3, null, interAgentPayload('Run deep audit'));
  insB.run(1, 17, 3, null, errorStepPayload('Individual quota reached.'));
  sumDb.prepare('insert into conversation_summaries (conversation_id, status, parent_conversation_id, not_fully_idle, killed, step_count, agent_name) values (?, ?, ?, 0, 0, 2, ?)')
    .run(CHILD_B, 'CASCADE_RUN_STATUS_IDLE', PARENT_ID, 'research');

  await resident.refresh();
  await team.checkpoint();
  const bCatalog = parent.session.events.find((e: any) => e.type === 'subagent/catalog' && e.data.label === 'Quota Tester');
  assert.ok(bCatalog);
  const bTask = parent.session.events.findLast((e: any) => e.type === 'team/task' && e.data.task.ownerId === bCatalog.data.childId)?.data.task;
  assert.equal(bTask.status, 'pending');
  assert.equal(bTask.description, 'Individual quota reached.');
});

test('turn hold at rootEnd, reused afterSeq preservation and malformed store degradation work safely', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout', 'setInterval'] });
  const { geminiHome, dataRoot, convDir } = await setupRoot(t);
  const parentDbPath = join(convDir, `${PARENT_ID}.db`);
  const db = createConvDb(parentDbPath);
  t.after(() => db.close());

  // Malformed subagent descriptor JSON must be ignored without throwing.
  const subDir = join(dataRoot, 'brain', PARENT_ID, '.system_generated', 'subagents');
  await mkdir(subDir, { recursive: true });
  await writeFile(join(subDir, 'broken.json'), '{not-json');

  const base = fakeBaseSession(PARENT_ID);
  const runtime = withAntigravityActivity({ session: async () => base.session }, { pollMs: 750 });

  const handle = await startOarRun({
    runtime, installation: { kind: 'available', via: 'executable' },
    sessionOptions: { env: { GEMINI_HOME: geminiHome } },
    prompt: 'Start background sleep', name: 'Antigravity',
    normalizer: new UniversalNormalizer({ id: 'antigravity', name: 'Antigravity', login: '' }),
    steering: false,
  });
  t.after(() => handle.close());
  const seen: any[] = [];
  const done = (async () => { for await (const event of handle.events) seen.push(event); })();

  base.emit({ kind: 'frame', body: { events: [{ kind: 'tool_call_started', callId: 'c1', tool: 'run_command', input: JSON.stringify({ CommandLine: 'next dev' }) }] } });
  // Command starts right before turn_ended without any prior poll -> rootEnd refresh must catch it and hold the turn!
  db.prepare('insert into steps (idx, step_type, status, task_details, step_payload) values (1, 132, 2, ?, ?)')
    .run(taskDetailsBlob({ taskId: `${PARENT_ID}/task-1`, summary: 'Hold test' }), toolResultPayload({ callId: 'c1', name: 'run_command' }));

  base.emit({ kind: 'frame', body: { events: [{ kind: 'text_delta', text: 'Started.' }, { kind: 'turn_ended', outcome: { kind: 'completed' } }] } });
  await flush();
  await flush();
  assert.equal(handle.backgroundActive, true, 'rootEnd refresh discovered background task and held the turn');
  assert.equal(seen.some((e) => e.type === 'turn-end'), false);
  for (let i = 0; i < 200 && !seen.some((e) => e.type === 'tool-result'); i++) await flush(); // the refresh at the end reads files
  assert.deepEqual(seen.filter((e) => e.type === 'tool-result').map((e) => [e.id, e.data?.background]), [['c1', true]],
    'the call of a command that never ends is over once it runs in the background: DSH waited for it, and held the answer and the next messages back (2026-12-29)');

  // Task finishes -> turn completes after idle grace.
  db.prepare('update steps set status = 3, step_payload = ? where idx = 1')
    .run(toolResultPayload({ callId: 'c1', name: 'run_command', output: 'Command exited with code 0.' }));
  t.mock.timers.tick(750);
  await flush();
  await flush();
  t.mock.timers.tick(5000);
  await done;
  assert.equal(seen.at(-1).ok, true);

  // Reused Turn 2 must preserve base seq so real Turn 2 events are never skipped by synthetic frames!
  const next = await startOarRun({
    runtime, installation: { kind: 'available', via: 'executable' },
    sessionOptions: { env: { GEMINI_HOME: geminiHome } },
    prompt: 'Second turn', name: 'Antigravity',
    normalizer: new UniversalNormalizer({ id: 'antigravity', name: 'Antigravity', login: '' }),
    steering: false, previous: handle,
  });
  t.after(() => next.close());
  const seen2: any[] = [];
  const done2 = (async () => { for await (const event of next.events) seen2.push(event); })();
  base.emit({ kind: 'frame', body: { events: [{ kind: 'text_delta', text: 'Second reply.' }, { kind: 'turn_ended', outcome: { kind: 'completed' } }] } });
  await done2;
  assert.equal(seen2.filter((e) => e.type === 'text-delta').map((e) => e.text).join(''), 'Second reply.');
  assert.equal(seen2.at(-1).ok, true);
});

test('stopping a background command ends it as stopped; a command that is not running or that cannot be told is refused', async (t) => {
  const { geminiHome, convDir } = await setupRoot(t);
  const db = createConvDb(join(convDir, `${PARENT_ID}.db`));
  t.after(() => db.close());
  const base = fakeBaseSession(PARENT_ID);
  const asked: any[] = [];
  let answer: any = { kind: 'accepted' };
  const update = db.prepare('update steps set status = 3, step_payload = ? where idx = 1');
  const runtime = withAntigravityActivity({ session: async () => Object.assign(base.session, { processId: () => 41 }) }, {
    pollMs: 60_000,
    stopCommand: async (target: any) => {
      asked.push(target);
      if (answer.kind === 'accepted') update.run(toolResultPayload({ callId: 'c1', name: 'run_command', output: 'Command exited with code 143.' }));
      return answer;
    },
  });
  const session = await runtime.session({}, { env: { GEMINI_HOME: geminiHome } });
  const registry = fakeJobRegistry();
  const resident = new OarResident(session, { onTasks: createHarnessJobs({ host: { jobs: () => registry }, route: 'antigravity' }).observe({ id: 'dsh-parent' }) });
  t.after(() => resident.close());
  db.prepare('insert into steps (idx, step_type, status, task_details, step_payload) values (1, 132, 2, ?, ?)')
    .run(taskDetailsBlob({ taskId: `${PARENT_ID}/task-1`, command: 'next dev' }), toolResultPayload({ callId: 'c1', name: 'run_command' }));
  await resident.refresh();

  answer = { kind: 'rejected', reason: 'unknown process' };
  assert.equal((await session.stopTask(`${PARENT_ID}/task-1`)).kind, 'rejected');
  assert.equal(resident.backgroundActive, true, 'a refused stop leaves the command running');
  answer = { kind: 'accepted' };
  const [job] = [...registry.jobs.values()] as any[];
  registry.kill(job.id);
  await flush();
  await resident.refresh();
  await flush();
  assert.equal(asked.at(-1).root, 41);
  assert.equal(asked.at(-1).command, 'next dev');
  assert.equal(job.status, 'killed', 'the exit code of the signal is not a failure');
  assert.equal(resident.backgroundActive, false);
  assert.equal((await session.stopTask(`${PARENT_ID}/task-1`)).kind, 'rejected');
});

test('the process of a command is told by its place, its start and its words, and is never guessed', () => {
  const row = (pid: number, ppid: number, pgid: number) => [pid, { pid, ppid, pgid, start: 's' }] as const;
  // agy 41 with its worker 42 and an MCP server 43 in one group; three commands below the worker, one with a child; another program's process.
  const table = new Map([row(41, 1, 41), row(42, 41, 41), row(43, 42, 41), row(50, 42, 50), row(51, 50, 50), row(52, 51, 52), row(60, 42, 60), row(70, 42, 70), row(80, 1, 80)]);
  const leaders = commandLeaders(table, 41);
  assert.deepEqual(leaders.map((entry: any) => entry.pid).sort(), [50, 60, 70]);
  assert.deepEqual(commandLeaders(table, 99), []);
  const details = parseProcessDetails([
    '   50 Tue Dec 29 02:12:32 2026     npm exec next dev -H 127.0.0.1 -p 3411',
    '   60 Tue Dec 29 02:12:33 2026     python3 -m http.server 3412',
    '   70 Tue Dec 29 02:40:00 2026     npm exec next dev -H 127.0.0.1 -p 3411',
  ].join('\n'));
  const at = Date.parse('Tue Dec 29 02:12:32 2026') + 693;
  const find = (command: string, startedAt = at) => (leaderOf({ leaders, details, command, startedAt }) as any)?.pid;
  assert.equal(find('cd /site && npx next dev -H 127.0.0.1 -p 3411'), 50);
  assert.equal(find('python3 -m http.server 3412'), 60);
  assert.equal(find('sleep 100'), undefined, 'two started together and neither has its words');
  assert.equal(find('cd /site && npx next dev -H 127.0.0.1 -p 3411', at + 3_600_000), undefined);
  assert.equal(find('cd /site && npx next dev -H 127.0.0.1 -p 3411', 0), undefined, 'a store without the start of a command finds nothing');
});
