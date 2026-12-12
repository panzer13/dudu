import { isHarness } from './catalog.mjs';

/** Use DSH's own command directory and hide its /plan entry on external routes. */
export function installPlanCommandScope(ctx) {
  const commands = ctx.get('commands');
  const runtime = commands?.typertRemote?.service ?? commands;
  if (typeof runtime?.list !== 'function' || typeof runtime?.execute !== 'function') return () => {};
  const originalList = runtime.list;
  const originalExecute = runtime.execute;
  const ownList = Object.getOwnPropertyDescriptor(runtime, 'list');
  const ownExecute = Object.getOwnPropertyDescriptor(runtime, 'execute');
  const availability = new WeakMap();
  let disposed = false;

  function list(agent) {
    const rows = originalList.call(this, agent);
    if (disposed) return rows;
    const supported = supportsPlanMode(ctx, agent);
    availability.set(agent.session, supported);
    return supported ? rows : Object.freeze(rows.filter(({ name }) => name !== 'plan'));
  }

  function execute(agent, line, ...args) {
    if (!disposed && isPlanInvocation(line) && !supportsPlanMode(ctx, agent)) return undefined;
    return originalExecute.call(this, agent, line, ...args);
  }

  runtime.list = list;
  runtime.execute = execute;
  const stop = ctx.on('session/event', (session, event) => {
    if (event.type !== 'model/selection') return;
    const supported = !isHarness(event.data.provider);
    if (availability.get(session) === supported) return;
    availability.set(session, supported);
    ctx.emit('commands/change');
  }, { global: true });
  return () => {
    disposed = true;
    stop();
    if (Object.getOwnPropertyDescriptor(runtime, 'list')?.value === list) {
      if (ownList) Object.defineProperty(runtime, 'list', ownList);
      else delete runtime.list;
    }
    if (Object.getOwnPropertyDescriptor(runtime, 'execute')?.value === execute) {
      if (ownExecute) Object.defineProperty(runtime, 'execute', ownExecute);
      else delete runtime.execute;
    }
  };
}

function supportsPlanMode(ctx, agent) {
  let provider;
  try { provider = agent.model?.current?.()?.provider; } catch { /* An older Agent may not have a model reader. */ }
  if (provider === undefined) {
    let selection;
    try { selection = ctx.sessionProjections?.stateOf?.(agent.session, 'modelSelection'); } catch { /* The session header still identifies a used route. */ }
    provider = (selection?.pending ?? selection?.lastUsed)?.provider
      ?? agent.session.requestHeader?.()?.config?.provider ?? agent.options?.provider;
  }
  return !isHarness(provider);
}

function isPlanInvocation(line) {
  return typeof line === 'string' && /^\/plan(?=$|[\t\n\r ])/u.test(line);
}
