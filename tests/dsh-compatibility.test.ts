import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { dshModelCatalog, dshRootContext, dshSessionProjection, dshSessionRecordWriter, dshWorkspacePath } from '../host/dudu-plugin/dsh-compat.mjs';

const manifest = JSON.parse(readFileSync(new URL('../host/dudu-plugin/package.json', import.meta.url), 'utf8'));
const dshRange = manifest.engines.dsh;

test('declares DSH 0.3 and 0.4 in the supported release range', () => {
  assert.equal(dshRange, '^0.3.0-rc.1 || ^0.4.0-rc.1');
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

test('reads the model controller with get, because the plugin must not name it in `inject`', async () => {
  const models = { groups: [{ id: 'deepseek-account', models: [{ id: 'flash' }] }] };
  const uninjected = (found: unknown) => ({
    get: (name: string) => (name === 'modelController' ? found : undefined),
    get modelController() { throw new Error('cannot get property "modelController" without inject'); },
  });
  assert.equal(await dshModelCatalog(uninjected({ catalog: async () => models })), models);
  assert.equal(await dshModelCatalog({ modelController: { catalog: async () => models } }), models);
  await assert.rejects(dshModelCatalog(uninjected(undefined)), /no model catalog service/);
});

// DSH waits for every service named, and one that lacks it never starts the plugin (0.5.1 and 0.5.3 on DSH 0.2.x, supported then, over `modelController`).
// Add a name only after the service is checked on DSH 0.3.0-rc.1 (the floor of `engines.dsh`), and read newer services with `ctx.get`.
test('names only the DSH services that the oldest supported DSH provides', () => {
  const source = readFileSync(new URL('../host/dudu-plugin/index.mjs', import.meta.url), 'utf8');
  const block = /export const inject = \{([\s\S]*?)\n\};/.exec(source)?.[1] ?? '';
  const named = [...block.replace(/\/\/.*$/gm, '').matchAll(/(\w+): (?:true|false)/g)].map((match) => match[1]);
  assert.deepEqual(named, [
    'connection', 'typertGateway', 'clientModules', 'webServer', 'llm', 'agents', 'sessions',
    'sessionProjections', 'sessionPersistence', 'workspaceRegistry',
    'sessionController', 'sessionQuery', 'permissionPresets', 'userQuestions', 'agentDefaultModel',
    'tools', 'agentPresets', 'loader', 'commands', 'jobs', 'attachments', 'fileUploads', 'deepseekAccount', 'credentials',
  ]);
});

test('reads the folder of a workspace from the workspace, or from its environment on DSH 0.4', () => {
  assert.equal(dshWorkspacePath({}, { id: 'w', path: '/work/dudu' }), '/work/dudu');
  const registry = { environments: { mainDirectory: (id: string) => {
    if (id !== 'env-1') throw new Error('unknown environment');
    return '/work/dudu';
  } } };
  assert.equal(dshWorkspacePath(registry, { id: 'w', defaultEnvironmentId: 'env-1' }), '/work/dudu');
  assert.equal(dshWorkspacePath(registry, { id: 'x', defaultEnvironmentId: 'gone' }), undefined);
});

test('loads the writer of plugin records from DSH\'s session store, and does without it when it is not there', async () => {
  const writer = () => {};
  assert.equal(await dshSessionRecordWriter({ import: async (name: string) => (name === '@deepseek-ai/dsh-session-store' ? { appendPluginRecord: writer } : {}) }), writer);
  assert.equal(await dshSessionRecordWriter({ import: async () => { throw new Error('missing module'); } }), undefined);
});

test('reads a session projection from the session controller, and nothing from a log that has to be migrated first', async () => {
  const expected = { seq: 9 };
  const answering = (kind: string) => ({ sessionController: { projections: async () => ({ kind, values: { activity: expected } }) } });
  assert.equal(await dshSessionProjection(answering('sequenced'), 'one', 'activity'), expected);
  assert.equal(await dshSessionProjection(answering('migration-required'), 'one', 'activity'), null);
});
