const PRIVATE = new Set(['cua', 'cua_run_code', 'run_code']);
export const isNativeEntry = (name) => typeof name === 'string' && !PRIVATE.has(name);

/** Keep Dudu's scoped tools native without changing the host or its other agents. */
export async function mountNativeTools(ctx, agentCtx) {
  const { NativeToolRegistry } = await ctx.loader.import('@deepseek-ai/dsh-tool-registry-native');
  class DuduRegistry extends NativeToolRegistry {
    get(name, scope) { return isNativeEntry(name) ? super.get(name, scope) : undefined; }
    getAll(scope) { return super.getAll(scope).filter((entry) => isNativeEntry(entry.name)); }
  }
  return agentCtx.tools.setRoot(new DuduRegistry());
}

/** One call, run as DSH runs them: a batch that belongs to the step. */
export async function executeNativeTool(tools, call) {
  const batch = await tools.execute({
    agent: call.agent, signal: call.signal, toolStep: call.toolStep,
    calls: [{ type: 'tool-call', id: call.callId, name: call.name, arguments: JSON.stringify(call.arguments) }],
  });
  const result = batch.results.find((entry) => entry.callId === call.callId)?.result;
  if (!result) throw Object.assign(new Error('UNSUPPORTED'), { code: 'UNSUPPORTED' });
  return result;
}
