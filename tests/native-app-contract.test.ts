import assert from 'node:assert/strict';
import { readdirSync, readFileSync } from 'node:fs';
import test from 'node:test';
import { createNativeBridge, NATIVE_METHODS } from '../host/native-bridge.mjs';
import { sampleResponses, shapeOf } from './support/app-contract-cases.mjs';

// What each released phone app asks the computer for. The plugin installs as the newest version while an iPhone app waits days for review, so a plugin change that drops or renames one of
// these breaks every phone that has not updated (owner, 2026-11-21). Keep one fixture per app that is out there (`app-contract-<app>.json`), and never take a name out of it while that build is in use.
const fixtures = new URL('./fixtures/', import.meta.url);
const files = readdirSync(fixtures).filter((name) => name.startsWith('app-contract-'));
const read = (name: string) => JSON.parse(readFileSync(new URL(name, fixtures), 'utf8'));
let samples: ReturnType<typeof sampleResponses> | undefined;
const currentResponses = () => samples ??= sampleResponses(new URL('..', import.meta.url).pathname);

for (const name of files.filter((file) => !file.includes('-shapes'))) {
  const contract = read(name);
  test(`the plugin still answers every request of ${contract.app}`, () => {
    const known = new Set<string>(NATIVE_METHODS);
    assert.deepEqual(contract.methods.filter((method: string) => !known.has(method)), []);
  });
}

// The answers themselves: every key an old app decodes, with the type it decodes. Recorded from the plugin of that build's commit (scripts/record-app-contract.mjs), never edited
// (a later case of the same build goes in a file of its own): the plugin of today may answer with more, not with less or with another type. `null` there means "optional, it was
// absent or empty": any type, or none, is fine.
test('the plugin of today still answers the way the plugin of every released app did, key for key', async () => {
  const now = await currentResponses();
  const lost: string[] = [];
  for (const name of files.filter((file) => file.includes('-shapes'))) {
    const recorded = read(name);
    for (const [answer, paths] of Object.entries<string[]>(recorded.shapes)) {
      const have = shapeOf(now[answer]);
      for (const entry of paths) if (!entry.endsWith(':null') && !have.has(entry)) lost.push(`${recorded.app} · ${answer}: ${entry}`);
    }
  }
  assert.deepEqual(lost, [], 'a key an app in use decodes is gone or has another type: keep it, or give the new shape only to apps that declared they understand it');
});

test('config.v1 carries only compact workflow values and leaves built-in navigation to the apps', async () => {
  const defaults = (): Array<{
    id: string;
    type: string;
    name: string | null;
    color: string | null;
    iconProgress: number | null;
    isDefault: boolean;
  }> => [
    { id: 'backlog', type: 'backlog', name: null, color: null, iconProgress: null, isDefault: false },
    { id: 'todo', type: 'todo', name: null, color: null, iconProgress: null, isDefault: true },
    { id: 'in_progress', type: 'in_progress', name: null, color: null, iconProgress: null, isDefault: false },
    { id: 'in_review', type: 'in_review', name: null, color: null, iconProgress: null, isDefault: false },
    { id: 'done', type: 'done', name: null, color: null, iconProgress: null, isDefault: false },
    { id: 'canceled', type: 'canceled', name: null, color: null, iconProgress: null, isDefault: false },
  ];
  let statuses = defaults();
  const bridge = createNativeBridge({
    rpc: { async call() { return {}; }, async open() { throw new Error('no streams'); } },
    board: {
      issues: async (action: string) => {
        if (action !== 'statuses') throw new Error(`unexpected issue action: ${action}`);
        return { outcome: 'success', statuses: statuses };
      },
      home: {
        async list(_tab: string, _row: unknown, _cursor: unknown, options: { includeStatuses: boolean }) {
          return { outcome: 'success', ...(options.includeStatuses ? { statuses: statuses } : {}) };
        },
      },
    },
  });
  const modern = { client: { platform: 'ios', capabilities: ['config.v1'] } };

  // Historical rows store NULL for the built-in progress values. They are still the shipped defaults, not a custom status list.
  const first = await bridge.dispatch('config.get', {}, modern);
  assert.match(first.v, /^[0-9a-f]{16}$/);
  assert.deepEqual(first.d, {});
  assert.deepEqual(await bridge.dispatch('config.get', { v: first.v }, modern), { v: first.v });
  await assert.rejects(bridge.dispatch('config.get', {}, {}), { code: 'UNSUPPORTED' });

  statuses = defaults();
  statuses[1].name = 'Ready';
  const renamed = await bridge.dispatch('config.get', { v: first.v }, modern);
  assert.notEqual(renamed.v, first.v);
  assert.deepEqual(renamed.d.s[1], { i: 1, n: 'Ready', f: 1 });

  statuses = [...defaults(), {
    id: 'blocked', type: 'in_progress', name: 'Blocked', color: '#123456', iconProgress: 0.25, isDefault: false,
  }];
  const custom = await bridge.dispatch('config.get', { v: renamed.v }, modern);
  assert.notEqual(custom.v, renamed.v);
  assert.deepEqual(custom.d.i, ['blocked']);
  assert.deepEqual(custom.d.s.at(-1), { i: -1, t: 2, n: 'Blocked', c: '#123456', p: 0.25 });

  // The board shape stays intact for released apps, while config.v1 clients receive the workflow once through config.get.
  const legacyBoard = await bridge.dispatch('board.list', { layout: 'chat', tab: 'all', filterData: true }, {});
  assert.deepEqual(legacyBoard.statuses, statuses);
  const compactBoard = await bridge.dispatch('board.list', { layout: 'chat', tab: 'all', filterData: true }, modern);
  assert.equal(Object.hasOwn(compactBoard, 'statuses'), false);
});
