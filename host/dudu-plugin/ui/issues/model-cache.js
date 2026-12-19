// The models of an agent in a project, read once for everything on the page that shows them (the issue form, the agent picker of an issue) and kept for three hours (owner, 2026-12-11: the picker
// turned for tens of seconds at every opening, and the same list was asked for again here and there). The computer keeps its own answer too and replaces it in the background; after three hours this one
// is served as it is while a new one is read, so that a picker never waits for a list it already had. A change of the providers (`dudu:providers-changed`) forgets them.

const TTL_MS = 3 * 60 * 60 * 1000;
const entries = new Map();
const flights = new Map();

export const modelsKey = (agent, project) => JSON.stringify([agent, project?.path]);

/** The answer kept for `key`, or undefined. */
export const cachedModels = (key) => entries.get(key)?.result;

/** The answer kept for `key` while it is fresh or old (an old one is replaced in the background); otherwise `read()`, once however many ask at the same time. */
export function loadModels(key, read, now = Date.now) {
  const entry = entries.get(key);
  if (entry && now() - entry.at < TTL_MS) return Promise.resolve(entry.result);
  if (!flights.has(key)) {
    const flight = read().then((result) => {
      entries.set(key, { result, at: now() });
      return result;
    }).finally(() => flights.delete(key));
    flights.set(key, flight);
  }
  if (entry) { flights.get(key).catch(() => {}); return Promise.resolve(entry.result); }
  return flights.get(key);
}

export const forgetModels = () => entries.clear();
if (typeof window !== 'undefined') window.addEventListener('dudu:providers-changed', forgetModels);
