import { test } from 'node:test';
import assert from 'node:assert/strict';
import { installPlanCommandScope } from '../host/providers/plan-commands.mjs';

function setup(provider: string) {
  const session = {};
  const agent = {
    session,
    model: { current: () => ({ provider }) },
  };
  const calls: unknown[][] = [];
  const rows = [{ name: 'goal' }, { name: 'plan' }, { name: 'compact' }];
  const runtime = {
    list() { return rows; },
    execute(...args: unknown[]) { calls.push(args); return { invoked: true }; },
  };
  const originalList = runtime.list;
  const originalExecute = runtime.execute;
  let sessionListener: ((eventSession: object, event: any) => void) | undefined;
  let emitted = 0;
  const ctx = {
    get(name: string) { return name === 'commands' ? { typertRemote: { service: runtime } } : undefined; },
    on(name: string, listener: typeof sessionListener) {
      assert.equal(name, 'session/event');
      sessionListener = listener;
      return () => { sessionListener = undefined; };
    },
    emit(name: string) { assert.equal(name, 'commands/change'); emitted++; },
  };
  const dispose = installPlanCommandScope(ctx as any);
  return { agent, calls, runtime, originalList, originalExecute, sessionListener: () => sessionListener, emitted: () => emitted, dispose };
}

test('the DSH route keeps plan available while a Codex route hides it and refuses direct execution', async () => {
  const native = setup('deepseek');
  const codex = setup('codex');
  const signal = new AbortController().signal;

  assert.deepEqual(native.runtime.list(native.agent).map(({ name }) => name), ['goal', 'plan', 'compact']);
  assert.deepEqual(codex.runtime.list(codex.agent).map(({ name }) => name), ['goal', 'compact']);

  assert.deepEqual(await native.runtime.execute(native.agent, '/plan', [], signal), { invoked: true });
  assert.equal(await codex.runtime.execute(codex.agent, '/plan off', [], signal), undefined);
  assert.deepEqual(await codex.runtime.execute(codex.agent, '/goal', [], signal), { invoked: true });
  assert.deepEqual(await codex.runtime.execute(codex.agent, '/planner', [], signal), { invoked: true });
  assert.equal(native.calls.length, 1);
  assert.deepEqual(codex.calls.map((args) => args[1]), ['/goal', '/planner']);

  native.dispose();
  codex.dispose();
});

test('a provider switch refreshes the command listing, and disposal restores DSH command methods', () => {
  const fixture = setup('deepseek');
  assert.ok(fixture.runtime.list(fixture.agent).some(({ name }) => name === 'plan'));

  fixture.sessionListener()?.(fixture.agent.session, { type: 'model/selection', data: { provider: 'codex' } });
  assert.equal(fixture.emitted(), 1);
  fixture.agent.model.current = () => ({ provider: 'codex' });
  assert.ok(!fixture.runtime.list(fixture.agent).some(({ name }) => name === 'plan'));

  fixture.dispose();
  assert.equal(fixture.runtime.list, fixture.originalList);
  assert.equal(fixture.runtime.execute, fixture.originalExecute);
});
