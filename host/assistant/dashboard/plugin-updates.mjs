import { randomUUID } from 'node:crypto';

export const DUDU_PACKAGE = 'dsh-dudu';
export const PLUGIN_UPDATE_ACTIONS = ['check', 'install'];
export const PLUGIN_CHECK_INTERVAL_MS = 6 * 60 * 60 * 1000;

function findOffer(list) {
  if (list?.status !== 'listed') return null;
  // Match the Plugins page's default choice. DSH lists only newer versions and supplies the compatibility verdicts.
  const candidate = list.versions.find((item) =>
    item.bundle && item.incompatible === undefined && item.deprecated === undefined && !item.prerelease);
  return candidate ? { version: candidate.version, registry: list.registry } : null;
}

function nativeNotice(answer) {
  if (!answer?.result) return { key: 'updateLost' };
  if (answer.result.application === 'restart-required') return { key: 'updateRestart', version: answer.to };
  if (answer.restore) {
    return !['failed', 'cancelled'].includes(answer.restore.application)
      ? { key: 'updateRestored', version: answer.from }
      : { key: 'updateBroken' };
  }
  if (answer.step === 'check') return { key: 'updateRefused', version: answer.to };
  if (answer.step === 'remove') return { key: 'updateRemoveFailed', version: answer.from };
  return { key: 'updateKept', version: answer.to };
}

/** Cache the DSH manager's answer for all windows. The caller keeps this state through the plugin's own reload. */
export function createPluginUpdates({ managerOf, installedVersion, cache = {}, now = Date.now }) {
  function snapshot() {
    const time = now();
    return {
      outcome: 'success',
      available: cache.offer?.version ?? null,
      checking: Boolean(cache.check),
      updating: Boolean(cache.update),
      checkInMs: Math.max(0, (cache.checkAt ?? 0) - time),
      notice: cache.notice?.until > time ? cache.notice : null,
    };
  }

  function check(manager) {
    if (cache.update) return;
    if (cache.installed !== installedVersion) {
      Object.assign(cache, { installed: installedVersion, offer: null, checkAt: 0, check: null });
    }
    if (cache.check || now() < cache.checkAt) return;
    cache.checkAt = now() + PLUGIN_CHECK_INTERVAL_MS;
    const pending = Promise.resolve()
      .then(() => manager.listVersions(DUDU_PACKAGE, {}))
      .then(findOffer)
      .catch(() => null)
      .then((offer) => {
        if (cache.check === pending) Object.assign(cache, { check: null, offer });
      });
    cache.check = pending;
  }

  function finish(id, answer) {
    const application = answer?.result?.application;
    const installed = answer?.step === 'install' && ['applied', 'overridden', 'restart-required'].includes(application);
    if (installed) {
      if (application !== 'restart-required') cache.installed = answer.to;
      cache.offer = null;
      cache.checkAt = now() + PLUGIN_CHECK_INTERVAL_MS;
    }
    cache.notice = installed && application !== 'restart-required' ? null : { id, until: now() + 60_000, ...nativeNotice(answer) };
    cache.update = null;
  }

  async function execute(action, { version } = {}, { wait = false, authorize } = {}) {
    const manager = managerOf();
    if (typeof manager?.listVersions !== 'function' || typeof manager?.updateBundle !== 'function') {
      return { outcome: 'error', code: 'unavailable' };
    }
    if (action === 'check') {
      check(manager);
      if (wait) await cache.check;
      return snapshot();
    }
    if (action !== 'install') return { outcome: 'error', code: 'unknown_operation' };
    if (cache.update) return snapshot();
    const offered = () => cache.installed === installedVersion && typeof version === 'string' && cache.offer?.version === version;
    if (!offered()) return { outcome: 'error', code: 'stale_update' };
    if (authorize) await authorize(version);
    if (cache.update) return snapshot();
    if (!offered()) return { outcome: 'error', code: 'stale_update' };

    const { registry } = cache.offer;
    const id = randomUUID();
    Object.assign(cache, { notice: null, check: null });
    // Return before DSH unloads this plugin. The DSH manager owns the operation and can finish even after that unload.
    cache.update = Promise.resolve().then(() => manager.updateBundle(DUDU_PACKAGE, version, { registry, requestId: id }))
      .then((answer) => finish(id, answer), () => finish(id));
    return snapshot();
  }

  return { execute };
}
