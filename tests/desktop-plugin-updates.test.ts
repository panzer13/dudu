import assert from 'node:assert/strict';
import test from 'node:test';
import {
  createPluginUpdates, DUDU_PACKAGE, PLUGIN_CHECK_INTERVAL_MS,
} from '../host/assistant/dashboard/plugin-updates.mjs';

const version = '0.6.0';
const registry = 'https://registry.example.test';
type ListedVersion = { version: string; bundle: boolean; prerelease: boolean; incompatible?: object; deprecated?: string };
const listed = (versions: ListedVersion[] = [{ version, bundle: true, prerelease: false }]) => ({
  status: 'listed', registry, versions,
});

test('DSH plugin updates require both native methods, and visible windows share DSH’s six-hour check', async () => {
  let now = 1000;
  let calls = 0;
  const cache = {};
  const manager = {
    listVersions: async (name: string, options: object) => {
      assert.equal(name, DUDU_PACKAGE);
      assert.deepEqual(options, {});
      calls += 1;
      return listed([
        { version: '1.0.0', bundle: false, prerelease: false },
        { version: '0.9.0', bundle: true, prerelease: false, incompatible: { required: '1.0.0' } },
        { version: '0.8.0', bundle: true, prerelease: false, deprecated: 'superseded' },
        { version: '0.7.0-beta.1', bundle: true, prerelease: true },
        { version, bundle: true, prerelease: false },
      ]);
    },
    updateBundle: () => assert.fail('Checking versions must not install an update.'),
  };
  const window = () => createPluginUpdates({ cache, installedVersion: '0.5.0', managerOf: () => manager, now: () => now });
  const legacy = createPluginUpdates({ installedVersion: '0.5.0', managerOf: () => ({ listBundles() {} }) });
  assert.equal((await legacy.execute('check')).code, 'unavailable');
  const first = window().execute('check');
  const second = window().execute('check', {}, { wait: true });
  assert.equal((await first).checking, true);
  assert.equal((await second).available, version);
  now += PLUGIN_CHECK_INTERVAL_MS - 1;
  const cached = await window().execute('check', {}, { wait: true });
  assert.equal(cached.available, version);
  assert.equal(cached.checkInMs, 1);
  assert.equal(calls, 1);
  now += 1;
  await window().execute('check', {}, { wait: true });
  assert.equal(calls, 2);
});

test('only the offered DSH update starts, and its result outlives the plugin instance', async () => {
  const cache: { update?: Promise<void> } = {};
  const installation = Promise.withResolvers<unknown>();
  const calls: unknown[][] = [];
  const manager = {
    listVersions: async () => listed(),
    updateBundle: (...args: unknown[]) => { calls.push(args); return installation.promise; },
  };
  const instance = (installedVersion: string) => createPluginUpdates({ cache, managerOf: () => manager, installedVersion });
  const old = instance('0.5.0');
  await old.execute('check', {}, { wait: true });
  assert.equal((await old.execute('install', { version: '1.0.0' })).code, 'stale_update');
  await assert.rejects(old.execute('install', { version }, { authorize: async () => { throw new Error('denied'); } }), /denied/);
  assert.deepEqual(calls, []);
  await Promise.all([old.execute('install', { version }), instance('0.5.0').execute('install', { version })]);
  assert.equal(calls.length, 1);
  assert.equal(calls[0][0], DUDU_PACKAGE);
  assert.equal(calls[0][1], version);
  assert.equal((calls[0][2] as { registry: string }).registry, registry);
  const newRuntime = instance(version);
  assert.equal((await newRuntime.execute('check')).updating, true);
  installation.resolve({ from: '0.5.0', to: version, step: 'install', result: { application: 'applied' } });
  await cache.update;
  const state = await newRuntime.execute('check');
  assert.equal(state.updating, false);
  assert.equal(state.available, null);
});

test('DSH’s rollback result leaves the offered update available for retry', async () => {
  const cache: { update?: Promise<void> } = {};
  const manager = {
    listVersions: async () => listed(),
    updateBundle: async () => ({
      from: '0.5.0', to: version, step: 'install', result: { application: 'failed' }, restore: { application: 'applied' },
    }),
  };
  const service = () => createPluginUpdates({ cache, managerOf: () => manager, installedVersion: '0.5.0' });
  await service().execute('check', {}, { wait: true });
  await service().execute('install', { version });
  await cache.update;
  const state = await service().execute('check');
  assert.equal(state.available, version);
  assert.equal(state.notice?.key, 'updateRestored');
});
