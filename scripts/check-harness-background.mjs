// The release check of a harness's background commands and of messages sent while it works (docs/manual-release-e2e.md):
//
//   node scripts/check-harness-background.mjs <harness id> [--bin <executable>] [--root <plugin's dist>] [--port 41000]
//
// It runs the installed CLI through dudu's own driver, bridge and jobs, with DSH's turn loop written out below (a stream, the mirrored
// tools, the wait for background work). Claude, Codex, Pi and Antigravity use the sign-in and a model of this computer; the others get a
// home of their own and the scripted model of the end-to-end tests. Nothing here touches DSH.
//
//   1. a message sent during the last command is answered, and the answer is shown;
//   2. two servers that never end go to the background: the answer is shown, and so is the one to a message sent meanwhile;
//   3. where the harness reports them, one of them is stopped alone;
//   4. while only a server runs, a message is answered, and so are two that DSH queued for its next turns, in their order and one a turn;
//   5. the stop ends the turn, and the next message is answered.
//
// Claude, Codex and Pi keep the test conversations in their own stores; their folder is printed at the end.
import { execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { connect } from 'node:net';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { parseArgs } from 'node:util';
import { startMockModel } from '../tests/e2e/mock-model.mjs';

const REAL = { claude: 'haiku', codex: undefined, pi: 'deepseek/deepseek-flash', antigravity: 'gemini-4-neon-low' };
/** Those that report a background command as a task of its own: the others leave it to the model. */
const REPORTS = ['claude', 'codex', 'antigravity', 'grok'];
/** No option for the background: the command ends in `&`, with its output in a file. */
const SHELL_ONLY = ['pi', 'opencode'];

const { values, positionals: [id] } = parseArgs({
  allowPositionals: true,
  options: { bin: { type: 'string' }, root: { type: 'string', default: fileURLToPath(new URL('../host', import.meta.url)) }, port: { type: 'string', default: '41000' } },
});
if (!id) throw new Error('Name a harness: node scripts/check-harness-background.mjs claude');
const root = resolve(values.root);
const load = (file) => import(pathToFileURL(join(root, file)).href);
const scratch = realpathSync(mkdtempSync(join(tmpdir(), 'dudu-harness-check-')));
const cwd = join(scratch, `work-${id}`);
const home = join(scratch, 'home');
mkdirSync(cwd);
if (!(id in REAL)) process.env.HOME = home; // before the driver reads it: a harness with the scripted model has nothing of this computer's
const mock = await startMockModel();

// ---- the harness ------------------------------------------------------------------------------------------------

const put = (path, value) => {
  mkdirSync(dirname(join(home, path)), { recursive: true });
  writeFileSync(join(home, path), typeof value === 'string' ? value : JSON.stringify(value));
};
/** Points a harness at the scripted model; returns its environment and the model's name. */
const SCRIPTED = {
  grok() {
    put('.grok/config.toml', `[models]\ndefault = "mock-1"\n[model."mock-1"]\nmodel = "mock-1"\nbase_url = "${mock.url}"\nname = "Mock"\napi_key = "x"\napi_backend = "chat_completions"\ncontext_window = 200000\n[cli]\nauto_update = false\n`);
    return { model: 'mock-1' };
  },
  kimi() {
    put('.kimi-code/config.toml', `default_model = "mock"\n[providers.m]\ntype = "openai"\nbase_url = "${mock.url}"\napi_key = "x"\n[models.mock]\nprovider = "m"\nmodel = "mock-1"\nmax_context_size = 200000\n`);
    return {};
  },
  opencode() {
    put('.config/opencode/opencode.json', { model: 'mock/mock-1', provider: { mock: { npm: '@ai-sdk/openai-compatible', name: 'Mock', options: { baseURL: mock.url, apiKey: 'x' }, models: { 'mock-1': { name: 'Mock', tool_call: true, limit: { context: 200000, output: 8000 } } } } } });
    return { model: 'mock/mock-1' };
  },
  qwen() {
    put('.qwen/settings.json', { security: { auth: { selectedType: 'openai' } }, model: { name: 'mock-1' } });
    return { env: { OPENAI_API_KEY: 'x', OPENAI_BASE_URL: mock.url, OPENAI_MODEL: 'mock-1' } };
  },
  codebuddy() {
    put('.codebuddy/models.json', { models: [{ id: 'mock-1', name: 'Mock', vendor: 'x', apiKey: 'x', maxInputTokens: 200000, maxOutputTokens: 8000, url: `${mock.url}/chat/completions`, supportsToolCall: true }], availableModels: ['mock-1'] });
    return { model: 'mock-1', env: { CODEBUDDY_API_KEY: 'x' } };
  },
};
async function harness() {
  if (!(id in REAL) && !SCRIPTED[id]) throw new Error(`${id} cannot be checked here: it needs a sign-in and has no scripted model.`);
  const { env = {}, model } = id in REAL ? { model: REAL[id] } : SCRIPTED[id]();
  if (id === 'antigravity') env.GEMINI_HOME = join(scratch, 'gemini'); // its conversations stay out of the person's list; the sign-in is in the keychain
  const provider = ['claude', 'codex', 'pi'].includes(id)
    ? (await load(`providers/drivers/${id}.mjs`))[`${id}Provider`]
    : (await load('providers/drivers/universal.mjs')).universalProviders.find((entry) => entry.id === id);
  const probe = await provider.probe(values.bin ? { override: resolve(values.bin) } : undefined);
  if (probe.state !== 'ready') throw new Error(`${id} is ${probe.state}: ${probe.reason ?? ''}`);
  console.log(`${id} ${probe.version}`);
  return { model, driver: provider.create({ installation: probe.installation, env: () => env, listingFolder: join(scratch, 'listing') }) };
}

// ---- DSH's turn loop --------------------------------------------------------------------------------------------

const began = Date.now();
const log = (...words) => console.log(((Date.now() - began) / 1000).toFixed(1).padStart(6), ...words);

async function conversation({ driver, model }) {
  const { HarnessBridge, createHarnessAdapter } = await load('providers/harness-bridge.mjs');
  const { createHarnessJobs } = await load('providers/jobs.mjs');
  const events = [];
  const messages = [];
  const answers = [];
  const jobs = [];
  const inbox = { nextStep: [], nextTurn: [] };
  const agent = { id: 'check', session: { header: { cwd } }, inbox, inject: (message) => inbox.nextStep.push(message) };
  const registry = {
    start({ label, run }) {
      const job = { id: `job-${jobs.length + 1}`, label: String(label), status: 'running' };
      const task = run({ id: job.id, append() {}, update() {} });
      job.cancel = () => task.cancel();
      void task.done.then((end) => { job.status = end.status; log(job.id, end.status, end.detail ?? ''); });
      jobs.push(job);
      log(job.id, 'runs in the background:', job.label.slice(0, 80));
      return job.id;
    },
    get: (jobId) => jobs.find((job) => job.id === jobId),
    wait: () => new Promise(() => {}),
  };
  const bridge = new HarnessBridge({ driver, agentOf: () => agent, permissionOf: () => 'danger-full-access', eventsOf: async () => events });
  bridge.jobs = createHarnessJobs({ host: { jobs: () => registry }, route: id });
  const adapter = createHarnessAdapter(bridge);
  let current;
  let onCall = () => {};

  async function turn(first, signal) {
    events.push({ type: 'turn/start', data: {} });
    inbox.nextStep.unshift(first);
    while (inbox.nextStep.length) {
      for (const message of inbox.nextStep.splice(0)) { events.push({ type: 'user/message', data: message }); messages.push(message); }
      const content = [];
      let finish;
      for await (const chunk of adapter.stream({ sessionId: agent.id, messages: [...messages], model, signal })) {
        if (chunk.type === 'block-end') content.push(chunk.block);
        if (chunk.type === 'finish') finish = chunk;
      }
      const answer = { role: 'assistant', source: { kind: 'model', provider: id, model, replayState: finish.replayState }, content };
      events.push({ type: 'assistant/message', data: { message: answer } });
      messages.push(answer);
      const words = content.filter((block) => block.type === 'text').map((block) => block.text).join('');
      if (words.trim()) { answers.push(words); log('answer', JSON.stringify(words.slice(0, 120))); }
      if (finish.reason.failure) throw new Error(`${finish.reason.failure.code}: ${finish.reason.failure.message}`);
      const calls = content.filter((block) => block.type === 'tool-call');
      for (const call of calls) {
        log('call', call.name, call.arguments.slice(0, 120));
        onCall(call);
        const result = await bridge.runOf(agent.id).waitTool(call.id, { signal });
        log('  =>', JSON.stringify(result.output).slice(0, 100), result.isError ? 'ERROR' : '');
        messages.push({ role: 'tool', source: { kind: 'tool', callId: call.id }, content: [{ type: 'text', text: String(result.output) }] });
      }
      if (calls.length) { inbox.nextStep.push(...inbox.nextStep.length ? [] : [context()]); continue; }
      if (!inbox.nextStep.length && bridge.runOf(agent.id)?.backgroundStep?.signal === signal) await bridge.waitForBackground(agent, signal);
    }
  }
  const user = (text) => ({ id: randomUUID(), role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text }] });
  const context = () => ({ id: randomUUID(), role: 'user', source: { kind: 'runtime-context' }, content: [] });
  return {
    answers, jobs,
    get running() { return Boolean(current); },
    calls(handler) { onCall = handler; },
    send(input) {
      const message = typeof input === 'string' ? user(input) : input;
      log('send', JSON.stringify(message.content[0].text.slice(0, 80)), current ? '(while the turn runs)' : '');
      if (current) { inbox.nextStep.push(message); bridge.yieldForInput(agent.id); return; }
      const stop = new AbortController();
      current = { stop };
      current.done = turn(message, stop.signal).then(() => 'completed', (error) => (stop.signal.aborted ? 'stopped' : `failed: ${error.message}`))
        .then((end) => {
          current = undefined;
          log('turn', end);
          events.push({ type: 'turn/end', data: { reason: { kind: end === 'completed' ? 'completed' : 'aborted' } } });
          if (end === 'completed' && inbox.nextTurn.length) this.send(inbox.nextTurn.shift());
          return end;
        });
    },
    /** DSH's default for Enter while a conversation runs: the message waits for the end of the turn. */
    queue(text) {
      if (!current) { this.send(text); return; }
      log('queue', JSON.stringify(text.slice(0, 80)));
      inbox.nextTurn.push(user(text));
      bridge.yieldForInput(agent.id);
    },
    stop() { log('stop'); const { done } = current; current.stop.abort(new Error('stop')); return done; },
    ended: () => current?.done,
    close: () => bridge.close(agent.id),
  };
}

// ---- the check -------------------------------------------------------------------------------------------------

const ports = [Number(values.port), Number(values.port) + 1];
const answersOn = (port) => new Promise((done) => {
  const socket = connect(port, '127.0.0.1');
  socket.once('connect', () => { socket.destroy(); done(true); });
  socket.once('error', () => done(false));
});
const until = async (what, seconds) => {
  for (const end = Date.now() + seconds * 1000; Date.now() < end; await new Promise((next) => setTimeout(next, 100))) if (await what()) return true;
  return false;
};
const server = (port) => `python3 -m http.server ${port} --bind 127.0.0.1${SHELL_ONLY.includes(id) ? ` > ${port}.log 2>&1 &` : ''}`;

const words = ['ECHO', 'mango', 'SERVERS', 'guava', 'papaya', 'cherry', 'walnut', 'lychee'];
const lastWord = ({ messages }) => {
  const asked = JSON.stringify(messages.filter((message) => message.role === 'user'));
  return words.reduce((last, word) => (asked.lastIndexOf(word) > asked.lastIndexOf(last) ? word : last));
};
const background = { Bash: { run_in_background: true, ...(id === 'kimi' ? { disable_timeout: true } : {}) }, bash: {}, run_shell_command: { is_background: true }, run_terminal_command: { block_until_ms: 0 } };
mock.replies = [
  ...Object.entries(background).flatMap(([name, options]) => [
    { when: (asked) => asked.tools.includes(name) && lastWord(asked) === 'ECHO', calls: ['one', 'two'].map((word) => ({ name, arguments: { command: `echo ${word}`, description: word } })), then: () => 'FINISHED' },
    { when: (asked) => asked.tools.includes(name) && lastWord(asked) === 'SERVERS', calls: ports.map((port) => ({ name, arguments: { command: server(port), description: `server ${port}`, ...options } })), then: () => 'STARTED' },
  ]),
  ...['mango', 'guava', 'papaya', 'cherry', 'walnut', 'lychee'].map((word) => ({ when: (asked) => lastWord(asked) === word, say: word })),
];

const failed = [];
const check = (name, passed) => { console.log(passed ? '  PASS' : '  FAIL', name); if (!passed) failed.push(name); };
/** Sends `text` as the second command of the running turn starts, the last moment at which a harness can still be given a message. */
const duringLastCommand = (talk, text) => { let calls = 0; talk.calls(() => { if (++calls === 2) talk.send(text); }); };

let talk;
try {
  talk = await conversation(await harness());
  const said = (word) => talk.answers.some((text) => text.toLowerCase().includes(word));

  duringLastCommand(talk, 'Also: say the word mango in your next answer.');
  talk.send('ECHO: run `echo one`, then `echo two`, each in a tool call of its own. Then answer with only the word FINISHED.');
  check('a message sent during the last command is answered', await until(() => said('mango'), 60));
  await Promise.race([talk.ended(), until(() => !talk.running, 15)]);

  duringLastCommand(talk, 'Also: say the word guava in your next answer.');
  talk.send(`SERVERS: run these two shell commands, each in a tool call of its own, ${SHELL_ONLY.includes(id) ? 'exactly as written' : "with your shell tool's own option for running in the background (no `&`, no nohup)"}. They are web servers that never end: do not wait for them, check them or stop them. When both are started, answer with only the word STARTED.\n1. ${server(ports[0])}\n2. ${server(ports[1])}`);
  check('the answer is shown although the servers run on', await until(() => said('started') || said('guava'), 60));
  check('both servers run', await until(async () => await answersOn(ports[0]) && await answersOn(ports[1]), 10));
  check('a message sent meanwhile is answered', await until(() => said('guava'), 30));

  const first = () => talk.jobs.find((job) => job.status === 'running' && job.label.includes(ports[0]));
  if (REPORTS.includes(id)) {
    check('both are listed as background commands', await until(() => talk.jobs.filter((job) => job.status === 'running').length === 2, 5));
    try { first().cancel(); } catch (error) { log('the stop was refused:', error.message); }
    check('one is stopped alone', await until(async () => !await answersOn(ports[0]), 8) && await answersOn(ports[1]));
  } else console.log('  ----', 'it does not report background commands: none is listed, and none can be stopped alone');

  talk.send('Say only the word papaya.');
  check('a message is answered while only a server runs', await until(() => said('papaya'), 30));
  talk.queue('Say only the word cherry.');
  talk.queue('Say only the word walnut.');
  const answerWith = (word) => talk.answers.findIndex((text) => text.toLowerCase().includes(word));
  check('two queued messages are answered one after the other while the server runs', await until(() => said('walnut'), 60)
    && said('cherry') && answerWith('cherry') < answerWith('walnut') && await answersOn(ports[1]));
  if (talk.running) check('the stop ends the turn', await Promise.race([talk.stop(), new Promise((done) => { setTimeout(done, 8000); })]) === 'stopped');
  talk.send('Say only the word lychee.');
  check('a message after that is answered', await until(() => said('lychee'), 30));
} finally {
  await Promise.race([talk?.close(), new Promise((done) => { setTimeout(done, 8000); })]);
  // A server that outlives its harness is ended here, once it is known to be the one this check started.
  await until(async () => !await answersOn(ports[0]) && !await answersOn(ports[1]), 3);
  for (const port of ports) {
    try {
      const pid = execFileSync('lsof', ['-nP', `-iTCP:${port}`, '-sTCP:LISTEN', '-t']).toString().trim();
      if (execFileSync('ps', ['-o', 'command=', '-p', pid]).toString().includes(`http.server ${port}`)) process.kill(Number(pid), 'SIGKILL');
    } catch { /* nothing listens there any more */ }
  }
  await mock.stop();
  rmSync(scratch, { recursive: true, force: true, maxRetries: 5 });
  if (['claude', 'codex', 'pi'].includes(id)) console.log(`The test conversation stays in ${id}'s own store, under the folder ${cwd}`);
}
console.log(failed.length ? `FAILED: ${failed.join('; ')}` : 'ALL PASSED');
process.exit(failed.length ? 1 : 0);
