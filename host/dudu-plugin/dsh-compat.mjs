export function dshRootContext(context) {
  const root = context?.[Symbol.for('cordis.root')];
  if (root) return root;
  try { return context?.root ?? context; }
  catch { return context; }
}

export async function dshModelCatalog(context) {
  let controller;
  // Read without naming it in the plugin's `inject`: a named service is waited for, and a DSH that lacks it never starts the plugin.
  try { controller = typeof context?.get === 'function' ? context.get('modelController') : undefined; } catch {}
  if (controller === undefined) { try { controller = context?.modelController; } catch {} }
  if (typeof controller?.catalog === 'function') return controller.catalog();
  throw new Error('This DSH has no model catalog service.');
}

/** The folder a workspace starts in. DSH 0.4 keeps it in the environment the workspace owns and has no `workspace.path`; undefined when the registry does not know it. */
export function dshWorkspacePath(registry, workspace) {
  if (typeof workspace?.path === 'string') return workspace.path;
  try { return registry?.environments?.mainDirectory(workspace.defaultEnvironmentId); }
  catch { return undefined; }
}

export async function dshSessionRecordWriter(loader) {
  if (typeof loader?.import !== 'function') return undefined;
  try { return (await loader.import('@deepseek-ai/dsh-session-store'))?.appendPluginRecord; }
  catch { return undefined; }
}

export async function dshSessionProjection(context, sessionId, key, signal) {
  const result = await context.sessionController.projections({ sessionId }, signal ?? new AbortController().signal);
  return result?.kind === 'sequenced' ? result.values?.[key] ?? null : null;
}
