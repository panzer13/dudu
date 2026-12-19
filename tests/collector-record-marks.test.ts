import assert from 'node:assert/strict';
import { test } from 'node:test';
import { applyRecordMarks, createRecordMarks } from '../host/dudu-plugin/ui/collector/record-marks.js';
import { shownRead } from '../host/dudu-plugin/ui/collector/shown-read.js';

const NOW = Date.UTC(2026, 10, 10, 12);
const row = (id: number, extra: any = {}) => ({ id, connector: 'mail', connectorName: 'Mail', at: NOW - id, done: false, issue: null, ...extra });
const page = (items: any[], nextCursor: string | null = null) => ({ items, nextCursor });
const shown = (marks: any, value: any, tab = 'todo', filter = {}) => applyRecordMarks(value, marks.getSnapshot(), { tab, filter }, NOW).items;

test('a mark updates before saving, survives an older read, and a restore survives the read started before it', () => {
  const marks = createRecordMarks();
  const a = row(1);
  const beforeClick = marks.beforeRead();
  const change = marks.begin('inbox/done', [a])!;
  assert.deepEqual(shown(marks, page([a])), [], 'the click removes the row without a response');
  assert.equal(shown(marks, page([]), 'done')[0].done, true);
  assert.equal(marks.begin('inbox/delete', change.records), null, 'do not send overlapping marks for the same row');
  const whileSaving = marks.beforeRead();
  change.settle(true, { ...a, done: true });
  marks.acceptRead(beforeClick);
  marks.acceptRead(whileSaving);
  assert.deepEqual(shown(marks, page([a])), [], 'a response already on its way cannot put the row back');

  const afterSave = marks.beforeRead();
  const restoring = marks.begin('inbox/restore', change.records)!;
  assert.deepEqual(shown(marks, page([])), [a], 'a restore puts the row back before its save');
  marks.acceptRead(afterSave);
  assert.deepEqual(shown(marks, page([])), [a], 'the first save\'s refresh does not erase the restore');
  restoring.settle(true, a);
  marks.acceptRead(marks.beforeRead());
  assert.equal(marks.getSnapshot().size, 0, 'a read after saving reconciles the overlay');
});

test('failed marks restore just their own rows, preserving another click and newly collected rows', () => {
  const marks = createRecordMarks();
  const [a, b, c] = [row(1), row(2), row(3)];
  const first = marks.begin('inbox/done', [a])!;
  const second = marks.begin('inbox/done', [b])!;
  first.settle(false);
  assert.deepEqual(shown(marks, page([b, c])), [a, c]);
  second.settle(true);
  const deleting = marks.begin('inbox/delete', [a, c])!;
  deleting.settle(true, a); // The public card intentionally has no deleted flag.
  for (const tab of ['todo', 'done']) assert.deepEqual(shown(marks, page([a, c]), tab).filter((record: any) => record.id !== b.id), []);
  const restoring = marks.begin('inbox/restore', deleting.records)!;
  assert.deepEqual(shown(marks, page([])), [a, c]);
  restoring.settle(false);
  assert.deepEqual(shown(marks, page([])), [], 'a failed restore leaves the deleted state');
});

test('optimistic moves respect the active tab, filters and loaded page, including deletion from handled', () => {
  const marks = createRecordMarks();
  const handled = row(1, { done: true });
  const deleted = marks.begin('inbox/delete', [handled])!;
  deleted.settle(true);
  const restore = marks.begin('inbox/restore', deleted.records)!;
  assert.deepEqual(shown(marks, page([]), 'done'), [handled]);
  assert.deepEqual(shown(marks, page([])), []);
  assert.deepEqual(shown(marks, page([]), 'done', { connector: ['lark'] }), []);
  restore.settle(true);
  marks.acceptRead(marks.beforeRead()); // a read after the save reconciles the overlay
  const old = row(4, { at: NOW - 40 * 86_400_000 });
  marks.begin('inbox/done', [old]);
  assert.deepEqual(shown(marks, page([]), 'done', { date: ['month'] }), []);
  assert.deepEqual(shown(marks, page([row(3, { done: true })], 'next'), 'done').map((item: any) => item.id), [3], 'an older moved row stays beyond the loaded page');
});

test('asking for the next page keeps the rows on the screen; another tab or filter does not (the white screen at the bottom of the handled tab)', () => {
  const firstPage = { key: 'done|1', scope: 'done', status: 'ready', value: page([row(1)], 'next') };
  assert.equal(shownRead(firstPage, 'done|1', 'done'), firstPage, 'its own read is shown');
  assert.equal(shownRead(firstPage, 'done|2', 'done'), firstPage, 'the first page stays while the longer read is on its way');
  assert.deepEqual(shownRead(firstPage, 'todo|1', 'todo'), { key: 'todo|1', scope: 'todo', status: 'loading', value: null }, 'another tab says loading');
  assert.equal(shownRead(firstPage, 'done-filtered|1', 'done-filtered').status, 'loading', 'another filter says loading');
  assert.equal(shownRead({ key: 'done|1', scope: 'done', status: 'error', value: null }, 'done|2', 'done').status, 'loading', 'a failed read has no rows to keep');
});
