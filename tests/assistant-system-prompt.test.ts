import assert from 'node:assert/strict';
import test from 'node:test';
import { registerPrompt } from '../host/assistant/home/system-prompt.mjs';

test('modern prompt sections refresh dynamic context before each step', async () => {
  const hooks: Record<string, Function> = {};
  let value = 'before';
  let section: any;
  const agentCtx = {
    systemPrompt: { section: (input: any) => { section = input; return () => {}; } },
    on: (name: string, handler: Function) => { hooks[name] = handler; },
  };

  registerPrompt(agentCtx, 'dudu:context', () => value, async () => { value = 'after'; });
  assert.equal(section.text(), 'before');
  assert.equal(await hooks['agent/pre-step']({}, async () => 'next'), 'next');
  assert.equal(section.text(), 'after');
});

test('older DSH keeps the assembly fallback and refreshes its prompt', async () => {
  const hooks: Record<string, Function> = {};
  let value = 'before';
  const agentCtx = {
    systemPrompt: {},
    on: (name: string, handler: Function) => { hooks[name] = handler; },
  };

  registerPrompt(agentCtx, 'dudu:context', () => value, async () => { value = 'after'; });
  await hooks['agent/pre-step']({}, async () => undefined);
  const assembly = await hooks['system-prompt/assemble']({}, {}, async () => ({ sections: [], contexts: [] }));
  assert.equal(assembly.sections[0].text, 'after');
});
