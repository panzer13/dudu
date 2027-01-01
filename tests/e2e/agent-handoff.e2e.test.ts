// T3 Code's provider switch in the real thing, the way the owner tried it in T3 (2026-12-09): one conversation goes Claude → ChatGPT →
// Claude → DeepSeek → ChatGPT through the issue's right-click Agent menu, in a real `dsh web` with real Claude Code and Codex CLIs
// (only the model behind them is scripted, mock-model.mjs). The switch sends nothing; the next message carries what the new agent has
// not seen: all of it the first time (Codex takes it as its own history, thread/inject_items), only the missed turns when an agent
// comes back to its own native session; DSH's own loop reads the whole conversation by itself.
//
// The rows the desktop draws (a handoff row above each message that carried one, a pending one at the end while another agent is chosen
// and nothing is sent) are only counted at the end, not looked at.
import assert from 'node:assert/strict';
import { realpath } from 'node:fs/promises';
import { after, afterEach, before, test } from 'node:test';
import type { Page } from 'playwright-core';
import { startDudu } from './harness.mjs';

let dudu: Awaited<ReturnType<typeof startDudu>>;
let project: { name: string; path: string };
before(async () => {
  dudu = await startDudu({
    model: {
      nativeClaude: true, nativeCodex: true,
      anthropicReplies: [{ say: '收到，消息正常。' }], responseReplies: [{ say: 'CODEX-ANSWER' }], replies: [{ say: 'DSH-ANSWER' }],
    },
  });
  project = { name: 'Handoff checks', path: await realpath(dudu.folder) };
  assert.equal((await dudu.api('projects/create', project)).outcome, 'success');
});
after(async () => { await dudu?.stop(); });
afterEach(async (context) => { await dudu.settle(context.name, context.passed === false); });

type Issue = { id: number; title: string; agent: string | null; session: string | null; sessionState: string; ask: string; sessions?: { key: string; state: string }[] };
const get = async (id: number) => (await dudu.api('issues/get', { id })).issue as Issue;
const toast = (page: Page, text: string) => page.getByText(text, { exact: true }).first();
async function until(what: string, check: () => boolean | Promise<boolean>, timeout = 60_000) {
  const started = Date.now();
  while (!await check()) {
    if (Date.now() - started > timeout) assert.fail(`${what} did not happen in ${timeout} ms.`);
    await new Promise((done) => setTimeout(done, 250));
  }
}
const idle = (issue: Issue) => Boolean(issue.session) && issue.ask === '' && Boolean(issue.sessions?.some((one) => one.key === issue.session && one.state === 'finished'));
// mock-model.mjs tags each request with its wire API: native Claude speaks `anthropic`, native Codex `responses`, DSH's own loop neither.
const calls = (api?: string) => dudu.model.requests.filter((request: any) => request.api === api && (api !== undefined || request.tools.length > 0));
const texts = (request: any) => request.messages.map((message: any) => message.text).join('\n');

async function switchTo(page: Page, id: number, agent: string) {
  const row = page.locator(`[data-issue-row="${id}"]`);
  await row.click({ button: 'right' });
  await page.getByRole('menuitem', { name: 'Agent A', exact: true }).click();
  const picker = page.getByRole('menu').last();
  await picker.getByRole('button', { name: agent, exact: true }).click();
  const model = picker.getByRole('option').first();
  await model.waitFor();
  await model.click();
  const effort = picker.getByRole('menuitemradio').first();
  if (await effort.count()) await effort.click();
  // a conversation that already ran is handed over only after the person confirms it
  await page.getByRole('dialog', { name: 'Switch agent', exact: true }).getByRole('button', { name: 'Confirm', exact: true }).click();
  await toast(page, `Assigned to ${agent}`).waitFor();
}
async function say(id: number, text: string, api: string | undefined) {
  const before = calls(api).length;
  const total = dudu.model.requests.length;
  assert.equal((await dudu.api('issues/reply', { id, text })).outcome, 'success');
  try { await until(`"${text}" to reach the model`, () => calls(api).length > before); }
  catch (error) {
    const since = dudu.model.requests.slice(total).map((request: any) => ({ api: request.api, model: request.model, tools: request.tools.length, prompt: String(request.prompt).slice(-200) }));
    throw new Error(`${(error as Error).message}\nissue: ${JSON.stringify(await get(id))}\nrequests since: ${JSON.stringify(since)}`);
  }
  await until(`"${text}" to be answered`, async () => idle(await get(id)) && (await get(id)).sessionState !== 'processing');
  return calls(api).at(-1);
}

test('Claude → ChatGPT → Claude → DeepSeek → ChatGPT in one conversation, each switch handed over as T3 Code does', async () => {
  // List first (the widget otherwise opens on Dudu's own conversation, with no row to right-click); kept on a reload (harness.mjs).
  const page = await dudu.openPanel();
  await page.evaluate(() => localStorage.setItem('dudu.issues.layout.v1', 'list'));
  await page.reload();
  await page.getByRole('button', { name: 'Dudu' }).first().click({ timeout: 60_000 });

  const { issue } = await dudu.api('issues/add', { fields: { title: '测试消息回复', brief: '测试一点消息，你简单回复就行', project } });
  assert.equal((await dudu.api('issues/assign', { id: issue.id, agent: 'claude' })).outcome, 'success');
  await until('the Claude turn to end', async () => idle(await get(issue.id)));
  const session = (await get(issue.id)).session;
  await page.locator(`[data-issue-row="${issue.id}"]`).waitFor();

  // To ChatGPT. The switch itself sends nothing and keeps the conversation.
  const quiet = dudu.model.requests.length;
  await switchTo(page, issue.id, 'ChatGPT');
  const codexIssue = await get(issue.id);
  assert.deepEqual([codexIssue.agent, codexIssue.session], ['codex', session], 'same conversation, another agent');
  assert.equal(dudu.model.requests.length, quiet, 'nothing is sent when the agent changes');

  const first = await say(issue.id, '我刚刚说了什么你知道吗', 'responses');
  // Codex took the history as items of its own thread, before the owner's message (T3's thread/inject_items).
  assert.ok(first.messages.some((message: any) => message.text.startsWith('Context handoff (full_thread_summary):\nProvider context handoff.')), texts(first));
  assert.ok(first.messages.some((message: any) => /^\[Historical user; user_message;[^\]]*\]\n测试消息回复\n\n测试一点消息，你简单回复就行$/.test(message.text)), texts(first));
  assert.ok(first.messages.some((message: any) => /^\[Historical assistant; assistant_message;[^\]]*\]\n收到，消息正常。$/.test(message.text)), texts(first));
  assert.equal(first.messages.findLast((message: any) => message.role === 'user').text.trim(), '我刚刚说了什么你知道吗', 'the prompt is the owner\'s message alone');

  // Back to Claude: its own native session resumes, and only the turn it missed goes with the next message.
  await switchTo(page, issue.id, 'Claude');
  const back = await say(issue.id, '你好', 'anthropic');
  assert.ok(back.messages.some((message: any) => message.text.includes('测试一点消息，你简单回复就行')), 'the resumed native session still has its own first turn');
  assert.match(back.prompt, /Context handoff \(delta_since_target_last_seen\):\nProvider context handoff\. Thread: dsh:[^.]+\. Covered app runs: 2-2\./);
  assert.match(back.prompt, /\[Historical user; user_message;[^\]]*\]\n我刚刚说了什么你知道吗/);
  assert.ok(back.prompt.endsWith('User message:\n你好'), back.prompt.slice(-200));
  assert.doesNotMatch(back.prompt, /\[Historical user; user_message;[^\]]*\]\n测试消息回复/, 'what Claude already has is not sent again');

  // DeepSeek is DSH's own loop: it reads the whole conversation itself, no handoff.
  await switchTo(page, issue.id, 'DeepSeek');
  const own = await say(issue.id, '第三句', undefined);
  assert.ok(['测试一点消息，你简单回复就行', '我刚刚说了什么你知道吗', '你好', '第三句'].every((said) => texts(own).includes(said)), texts(own));
  assert.doesNotMatch(texts(own), /Context handoff/);

  // ChatGPT again: its thread resumes; it gets the two turns it missed (Claude's and DeepSeek's), nothing it had.
  await switchTo(page, issue.id, 'ChatGPT');
  const again = await say(issue.id, '第四句', 'responses');
  const delta = again.messages.filter((message: any) => message.text.startsWith('Context handoff (delta_since_target_last_seen):'));
  assert.equal(delta.length, 1, texts(again));
  assert.match(delta[0].text, /Covered app runs: 3-4\./);
  assert.ok(again.messages.some((message: any) => /^\[Historical user; user_message;[^\]]*\]\n第三句$/.test(message.text)), texts(again));
  assert.equal(again.messages.findLast((message: any) => message.role === 'user').text.trim(), '第四句');

  assert.equal((await get(issue.id)).session, session, 'one conversation from start to end');
  const { handoffs } = await dudu.api('context-handoff/list', {});
  const ours = handoffs.filter((record: any) => `dsh:${record.sessionId}` === session);
  // DeepSeek is recorded too (T3 Code records every switch); its own loop needed nothing delivered.
  assert.deepEqual(ours.map((record: any) => [record.from.route, record.to.route, record.strategy]), [
    ['claude', 'codex', 'full_thread_summary'], ['codex', 'claude', 'delta_since_target_last_seen'], ['claude', 'deepseek', 'native_replay'], ['deepseek', 'codex', 'delta_since_target_last_seen'],
  ]);
  assert.deepEqual([ours[2].status, ours[2].rpcIds.length], ['native', 1], 'the line is drawn above the message that carried it');

  // What the owner sees: a row above each message that carried a handoff (已交接), and one at the end while another agent is chosen and
  // nothing is sent yet (待交接), which the message turns into the first.
  await page.evaluate(() => localStorage.setItem('dudu.issues.layout.v1', 'chat'));
  await page.reload();
  await page.getByRole('button', { name: 'Dudu' }).first().click({ timeout: 60_000 });
  await page.locator('.dudu-conversation-row').and(page.getByTitle(issue.title)).click(); // the layout opens on Dudu's own conversation
  const rows = async () => (await page.getByRole('note').evaluateAll((nodes) => nodes.map((node) => node.getAttribute('aria-label') ?? ''))).filter((label) => label.startsWith('Context handoff'));
  await until('a row above each of the four messages that carried a handoff', async () => (await rows()).length === 4);
  assert.deepEqual((await rows()).filter((label) => label.startsWith('Context handoff pending')), [], 'nothing is pending after a message');
  assert.equal((await dudu.api('issues/assign', { id: issue.id, agent: 'claude' })).outcome, 'success');
  await until('the pending row', async () => (await rows()).filter((label) => label.startsWith('Context handoff pending')).length === 1);
  assert.equal((await rows()).length, 5);
  await page.close();
});
