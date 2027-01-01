import { readFileSync, renameSync, writeFileSync } from 'node:fs';
import { isAbsolute } from 'node:path';
import { HARNESS_IDS, providerDefault, providerFamily, sessionProviders } from '../../providers/catalog.mjs';
import { withAbort } from '../../providers/async.mjs';
import { modelBadge } from '../../model-badge.mjs';

const DEFAULTS_TTL_MS = 3 * 60 * 60 * 1000;
const DEFAULTS_RETRY_MS = 15 * 60 * 1000;
const MAX_KEPT_DEFAULTS = 100;

/** An explicit initial selection belongs to the chosen agent family. */
export function validIssueSelection(selection, agent) {
  return selection === undefined || Boolean(selection && typeof selection === 'object' && !Array.isArray(selection)
    && typeof selection.provider === 'string' && selection.provider.length > 0 && selection.provider.length <= 300
    && providerFamily(selection.provider) === agent
    && typeof selection.model === 'string' && selection.model.length > 0 && selection.model.length <= 1000
    && (selection.reasoningEffort === undefined || typeof selection.reasoningEffort === 'string'
      && selection.reasoningEffort.length > 0 && selection.reasoningEffort.length <= 64)
    && Object.keys(selection).every((key) => ['provider', 'model', 'reasoningEffort'].includes(key)));
}

/**
 * What a harness is set to use in a project (its configured model and effort), read once and kept (owner, 2026-12-11: the picker of an issue's agent turned for tens of seconds at every opening).
 * Claude's settings are read by starting Claude, and a read that took longer than an API request may last (3 s) failed the whole request, which the page then asked again, each time with another Claude.
 * An answer never waits for it now: it is the one kept, which is replaced by a read in the background, silently and at most every three hours (and, after a failed read, not before 15 minutes).
 * Until there is one the harness's own default in the catalog is the choice. What is kept is in a file, so that a restart does not read it again.
 */
export function createDefaultsCache({ read, file, now = Date.now, ttlMs = DEFAULTS_TTL_MS, retryMs = DEFAULTS_RETRY_MS }) {
  const entries = new Map();
  const flights = new Map();
  const failedAt = new Map();
  if (file) {
    try {
      const saved = JSON.parse(readFileSync(file, 'utf8'));
      for (const [key, entry] of Array.isArray(saved?.entries) ? saved.entries : []) {
        if (typeof key === 'string' && Number.isFinite(entry?.at)) entries.set(key, { value: entry.value ?? null, at: entry.at });
      }
    } catch { /* nothing kept yet */ }
  }
  function save() {
    if (!file) return;
    const kept = [...entries].sort((a, b) => b[1].at - a[1].at).slice(0, MAX_KEPT_DEFAULTS);
    try {
      writeFileSync(`${file}.tmp`, JSON.stringify({ version: 1, entries: kept }));
      renameSync(`${file}.tmp`, file);
    } catch { /* it stays in memory */ }
  }
  function refresh(key, agent, cwd) {
    if (flights.has(key)) return;
    const flight = Promise.resolve().then(() => read(agent, cwd)).then((value) => {
      entries.set(key, { value: value ?? null, at: now() });
      failedAt.delete(key);
      save();
    }, () => { failedAt.set(key, now()); }).finally(() => flights.delete(key));
    flights.set(key, flight);
  }
  return {
    /** What is kept for the harness in this folder, at once. A missing or old one starts a read in the background. */
    get(agent, cwd) {
      const key = `${agent}\0${cwd}`;
      const entry = entries.get(key);
      const retryAt = (failedAt.get(key) ?? -Infinity) + retryMs;
      if ((!entry || now() - entry.at >= ttlMs) && now() >= retryAt) refresh(key, agent, cwd);
      return entry?.value;
    },
    /** Resolves when no read is under way. */
    idle: () => Promise.all([...flights.values()]),
  };
}

/** The models of some catalog groups as every form that picks one takes them: the model, the route it is on, and the thinking levels it has. */
export const modelChoices = (groups) => groups.flatMap((group) => (group.models ?? []).map((model) => ({
  id: `${group.id}:${model.id}`, provider: group.id, model: model.id, name: model.name || model.id,
  // The catalog's group (account, API key, route) and badge, so that two models of one name can be told apart (owner, 2026-12-14). Optional: apps that do not know them ignore them.
  group: group.name || group.id,
  ...modelBadge(model.badge),
  efforts: model.reasoning?.efforts ?? [],
  ...(model.reasoning?.defaultEffort ? { defaultEffort: model.reasoning.defaultEffort } : {}),
})));

/** Values for all three creation forms, using the same defaults as the session starter. */
export function createIssueModels(dsh, options = {}) {
  const defaults = createDefaultsCache({ read: (agent, cwd) => dsh.defaults?.(agent, { cwd }), ...options });
  async function issueModels({ agent, project } = {}) {
    if (![...HARNESS_IDS, 'deepseek'].includes(agent) || !project?.path || !isAbsolute(project.path)) {
      return { outcome: 'needs_clarification', code: 'invalid_arguments' };
    }
    const catalog = await withAbort(dsh.models(), AbortSignal.timeout(2800));
    const provider = sessionProviders(catalog).find((entry) => entry.id === agent);
    if (!provider) return { outcome: 'error', code: 'provider_unavailable' };
    const models = modelChoices(provider.groups);
    const configured = defaults.get(agent, project.path);
    const fallback = providerDefault(provider, catalog);
    const current = configured?.model
      ? models.find((model) => model.model === configured.model)
      : models.find((model) => model.provider === fallback.provider && model.model === fallback.model);
    if (!current) return { outcome: 'success', models, selection: null };
    const inherited = current.provider === fallback.provider && current.model === fallback.model ? fallback.reasoningEffort : undefined;
    const effort = configured?.effort ?? inherited ?? current.defaultEffort;
    return {
      outcome: 'success', models,
      selection: {
        provider: current.provider, model: current.model,
        ...(current.efforts.some((level) => level.id === effort) ? { reasoningEffort: effort }
          : current.defaultEffort ? { reasoningEffort: current.defaultEffort } : {}),
      },
    };
  }
  issueModels.idle = defaults.idle;
  return issueModels;
}
