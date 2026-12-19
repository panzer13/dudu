import assert from 'node:assert/strict';
import test from 'node:test';
import { applyListDelta, createListHistory } from '../host/native-list-delta.mjs';

const row = (id: string, at: number, extra: Record<string, unknown> = {}) => ({ id, receivedAt: at, title: `t-${id}`, ...extra });
// The order of a list is the rows' own: newest first, and the id for a tie, as the board's is.
const sorted = (rows: any[]) => [...rows].sort((a, b) => b.receivedAt - a.receivedAt || a.id.localeCompare(b.id, 'en'));

test('a phone that holds an older version is told only the rows that are new or different and the ids that are gone, and applying them gives back the list', () => {
  const history = createListHistory();
  const before = sorted([row('a', 5), row('b', 4), row('c', 3), row('d', 2)]);
  history.record('v1', before);
  // b got a message (changed and moved to the top), c is gone, e is new in the middle.
  const after = sorted([row('a', 5), row('b', 6), row('d', 2), row('e', 3)]);
  const delta: any = history.since('v1', after);
  assert.deepEqual(delta.upserts.map((item: any) => [item.row.id, item.after]), [['b', null], ['e', 'a'], ].sort(), 'upserts are told in the order of the new list');
  assert.deepEqual(delta.removed, ['c']);
  assert.equal(delta.count, 4);
  assert.deepEqual(applyListDelta(before, delta), after);
});

test('a list that did not change has an empty delta, and a version that is not remembered has none', () => {
  const history = createListHistory();
  const rows = sorted([row('a', 5), row('b', 4)]);
  history.record('v1', rows);
  assert.deepEqual(history.since('v1', rows), { upserts: [], removed: [], count: 2 });
  assert.equal(history.since('nope', rows), undefined);
  assert.equal(history.since(7 as any, rows), undefined);
});

test('the delta of any change gives back the list: rows added, removed, edited and moved in one go', () => {
  const history = createListHistory();
  let seed = 7;
  const next = () => (seed = (seed * 1103515245 + 12345) % 2147483648);
  for (let round = 0; round < 200; round++) {
    const ids = Array.from({ length: 30 }, (_, i) => `r${i}`);
    const make = () => sorted(ids.filter(() => next() % 4 !== 0).map((id) => row(id, next() % 20, { n: next() % 3 })));
    const before = make();
    const after = make();
    history.record('before', before);
    const delta = history.since('before', after);
    assert.ok(delta);
    assert.deepEqual(applyListDelta(before, delta!), after, `round ${round}`);
  }
});

test('a list with a row that has no id, or the same id twice, is never remembered, so it is always sent whole', () => {
  const history = createListHistory();
  history.record('dup', [row('a', 1), row('a', 2)]);
  assert.equal(history.since('dup', [row('a', 1)]), undefined);
  history.record('none', [{ title: 'x' } as any]);
  assert.equal(history.since('none', [row('a', 1)]), undefined);
  assert.equal(history.since('v', [{ title: 'x' } as any]), undefined);
});

test('only the last few versions are remembered', () => {
  const history = createListHistory({ keep: 3 });
  const rows = [row('a', 1)];
  for (const version of ['v1', 'v2', 'v3', 'v4']) history.record(version, rows);
  assert.equal(history.since('v1', rows), undefined);
  assert.ok(history.since('v2', rows));
  assert.ok(history.since('v4', rows));
});

test('a delta that does not make a list of the count it says is refused by the one who applies it', () => {
  const rows = [row('a', 2), row('b', 1)];
  assert.equal(applyListDelta(rows, { upserts: [], removed: ['b'], count: 2 }), undefined);
  assert.equal(applyListDelta(rows, { upserts: [{ after: 'zzz', row: row('c', 3) }], removed: [], count: 3 }), undefined, 'a row placed after one that is not there');
});
