export function dshRootContext(context) {
  const root = context?.[Symbol.for('cordis.root')];
  if (root) return root;
  try { return context?.root ?? context; }
  catch { return context; }
}

export async function dshModelCatalog(context) {
  let modern;
  let legacy;
  // DSH 0.3's service, absent on 0.2.x: read it without naming it in the plugin's `inject` (a named service is waited for, and a DSH that lacks it never starts the plugin).
  try { modern = typeof context?.get === 'function' ? context.get('modelController') : undefined; } catch {}
  if (modern === undefined) { try { modern = context?.modelController; } catch {} }
  try { legacy = context?.sessionController; } catch {}
  if (typeof modern?.catalog === 'function') return modern.catalog();
  if (typeof legacy?.modelCatalog === 'function') return legacy.modelCatalog();
  throw new Error('This DSH has no model catalog service.');
}

export async function dshSessionRecordWriter(loader) {
  if (typeof loader?.import !== 'function') return undefined;
  for (const moduleName of ['@deepseek-ai/dsh-session-store', '@deepseek-ai/dsh-session']) {
    try {
      const module = await loader.import(moduleName);
      if (typeof module?.appendPluginRecord === 'function') return module.appendPluginRecord;
    } catch {}
  }
  return undefined;
}

export async function dshSessionProjection(context, sessionId, key, signal) {
  const controller = context.sessionController;
  if (typeof controller?.projections === 'function') {
    const result = await controller.projections({ sessionId }, signal ?? new AbortController().signal);
    return result?.kind === 'sequenced' ? result.values?.[key] ?? null : null;
  }

  const query = context.sessionQuery;
  if (typeof query?.inspectSession === 'function') {
    try {
      return await query.inspectSession(sessionId, (session) => context.sessionProjections.stateOf(session, key), signal);
    } catch (error) {
      if (error?.code === 'SESSION_QUERY_SESSION_NOT_FOUND') return null;
      throw error;
    }
  }

  if (typeof query?.observeSession !== 'function') return null;
  const observation = await query.observeSession(sessionId, { projectionMode: 'all', ...(signal ? { signal } : {}) });
  try {
    signal?.throwIfAborted();
    return observation.projections?.values?.[key] ?? null;
  } finally {
    observation[Symbol.dispose]?.();
  }
}
