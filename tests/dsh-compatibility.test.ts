import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { dshModelCatalog, dshRootContext, dshSessionProjection, dshSessionRecordWriter } from '../host/dudu-plugin/dsh-compat.mjs';

const manifest = JSON.parse(readFileSync(new URL('../host/dudu-plugin/package.json', import.meta.url), 'utf8'));
const dshRange = manifest.engines.dsh;

test('declares DSH 0.3.0-rc.2 and 0.3.1 in the supported release range', () => {
  assert.equal(dshRange, '^0.2.1-alpha.3 || ^0.3.0-rc.1');
  assert.ok(manifest.files.includes('dsh-compat.mjs'));
});

test('gets the root Cordis context without reading an uninjected property', () => {
  const root = {};
  const context = { [Symbol.for('cordis.root')]: root };
  assert.equal(dshRootContext(context), root);
  const olderRoot = {};
  const olderContext = { root: olderRoot };
  assert.equal(dshRootContext(olderContext), olderRoot);
  const standalone = {};
  assert.equal(dshRootContext(standalone), standalone);
  const cordisProxy = new Proxy({}, { get: (_target, key) => {
    if (key === Symbol.for('cordis.root')) return undefined;
    throw new Error(`cannot get property ${String(key)} without inject`);
  } });
  assert.equal(dshRootContext(cordisProxy), cordisProxy);
});

test('reads model catalogs from the current model controller and the legacy session controller', async () => {
  const modern = { groups: [{ id: 'deepseek-account', models: [{ id: 'flash' }] }] };
  assert.equal(await dshModelCatalog({ modelController: { catalog: async () => modern } }), modern);
  const old = { groups: [{ id: 'claude', models: [{ id: 'sonnet' }] }] };
  assert.equal(await dshModelCatalog({ sessionController: { modelCatalog: async () => old } }), old);
  await assert.rejects(dshModelCatalog({}), /no model catalog service/);
});

test('loads plugin records from the renamed session-store module, with a legacy fallback', async () => {
  const writer = () => {};
  const calls: string[] = [];
  const modern = await dshSessionRecordWriter({ import: async (name: string) => {
    calls.push(name);
    if (name === '@deepseek-ai/dsh-session-store') return { appendPluginRecord: writer };
    throw new Error('missing module');
  } });
  assert.equal(modern, writer);
  assert.deepEqual(calls, ['@deepseek-ai/dsh-session-store']);

  calls.length = 0;
  const legacy = await dshSessionRecordWriter({ import: async (name: string) => {
    calls.push(name);
    if (name === '@deepseek-ai/dsh-session') return { appendPluginRecord: writer };
    throw new Error('missing module');
  } });
  assert.equal(legacy, writer);
  assert.deepEqual(calls, ['@deepseek-ai/dsh-session-store', '@deepseek-ai/dsh-session']);
});

test('reads exact session projections across controller, legacy query, and observation APIs', async () => {
  const expected = { seq: 9 };
  const controller = { sessionController: { projections: async () => ({ kind: 'sequenced', values: { activity: expected } }) } };
  assert.equal(await dshSessionProjection(controller, 'one', 'activity'), expected);
  assert.equal(await dshSessionProjection({ sessionController: { projections: async () => ({ kind: 'migration-required', values: { activity: { seq: 4 } } }) } }, 'one', 'activity'), null);

  const legacy = { sessionQuery: { inspectSession: async (_id: string, read: (session: unknown) => unknown) => read({ id: 'one' }) },
    sessionProjections: { stateOf: (session: any, key: string) => session.id === 'one' && key === 'activity' ? expected : null } };
  assert.equal(await dshSessionProjection(legacy, 'one', 'activity'), expected);

  let disposed = false;
  const observing = { sessionQuery: { observeSession: async () => ({ projections: { values: { activity: expected } }, [Symbol.dispose]() { disposed = true; } }) } };
  assert.equal(await dshSessionProjection(observing, 'one', 'activity'), expected);
  assert.equal(disposed, true);
});
