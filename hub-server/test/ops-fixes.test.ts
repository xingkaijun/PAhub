import test from 'node:test';
import assert from 'node:assert/strict';
import { debounceEditSave } from '../../lib/auto-save';
import { clearOwnSaves, isOwnChange, noteOwnSave } from '../../lib/own-saves';
import { toLobbyCards } from '../../components/lobby/lobbyModel';

test('edit saves wait for a pause in editing and run once', () => {
  let saves = 0, pending: (() => void) | undefined, cancelled = 0;
  const edits = debounceEditSave(() => saves++, 4000, ((fn: () => void) => { pending = fn; return 1; }) as any, (() => { cancelled++; }) as any);
  edits.touch(); edits.touch(); edits.touch();
  assert.equal(cancelled, 2, 'each new edit restarts the wait');
  pending!(); assert.equal(saves, 1);
  edits.touch(); edits.stop(); assert.equal(cancelled, 3);
});

test("own saves are not reported as other people's updates, for a limited time", () => {
  clearOwnSaves();
  noteOwnSave('p', ['d1'], false, 1000);
  assert.equal(isOwnChange('p', 'd1', ['status'], 2000), true);
  assert.equal(isOwnChange('p', 'd2', ['status'], 2000), false);
  assert.equal(isOwnChange('other', 'd1', ['status'], 2000), false);
  assert.equal(isOwnChange('p', 'd1', ['status'], 1000 + 16_000), false, 'old saves expire');
  noteOwnSave('p', [], true, 50_000);
  assert.equal(isOwnChange('p', 'any', ['project-data'], 51_000), true, 'own settings save fans out to every drawing');
  assert.equal(isOwnChange('p', 'any', ['status'], 51_000), false);
});

test('hall cards show the year on the update date', () => {
  const [card] = toLobbyCards([{ id: 'a', name: 'PG-VLEC-H2684', drawingCount: 4, approvedCount: 1, lastUpdated: '2026-03-05T10:00:00' }]);
  assert.equal(card.updated, '2026-03-05'); assert.equal(card.completion, 25);
});

import { mergeNewest } from '../../lib/audit-merge';
import { drawingMatchesSearch } from '../../lib/drawing-search';
import { resolveDrawings, resolveReviewers, matchesAssignee } from '../../lib/command-targets';

test('daily log live refresh keeps loaded pages and adds new entries on top', () => {
  const e = (id: number, at: string) => ({ id: String(id), createdAt: at } as any);
  const loaded = [e(5, '2026-12-08T05'), e(4, '2026-12-08T04'), e(1, '2026-12-01T00')];
  const merged = mergeNewest(loaded, [e(6, '2026-12-08T06'), e(5, '2026-12-08T05')]);
  assert.deepEqual(merged.map(x => x.id), ['6', '5', '4', '1']);
  assert.equal(mergeNewest(loaded, [e(5, '2026-12-08T05')]), loaded);
});

test('search matches reviewer display names and supports + and /', () => {
  const d = { id: 'x', customId: 'H-01', drawingNo: 'HUL-100', title: 'Shell plate', discipline: 'Hull', assignees: ['u-7'], remarks: [] } as any;
  const nameOf = (id: string) => id === 'u-7' ? '王伟' : undefined;
  assert.equal(drawingMatchesSearch(d, '王伟', nameOf), true);
  assert.equal(drawingMatchesSearch(d, 'shell+王', nameOf), true);
  assert.equal(drawingMatchesSearch(d, 'piping/hul-1', nameOf), true);
  assert.equal(drawingMatchesSearch(d, 'piping+shell', nameOf), false);
});

test('commands report unknown drawings and refuse reviewers not on the team', () => {
  const drawings = [{ id: '1', customId: 'A1', drawingNo: 'DWG-100' }, { id: '2', customId: 'A2', drawingNo: 'DWG-101' }] as any[];
  const r = resolveDrawings(drawings, ['a1', 'A9', 'dwg-10'], true);
  assert.deepEqual(r.found.map(d => d.id), ['1']); assert.deepEqual(r.missing, ['A9']); assert.deepEqual(r.ambiguous, ['dwg-10']);
  const people = [{ id: 'u1', name: '李娜' }, { id: 'u2', name: 'Kevin' }];
  assert.deepEqual(resolveReviewers(['李娜', 'kevin', 'ghost'], people, true), { values: ['u1', 'u2'], unknown: ['ghost'] });
  assert.deepEqual(resolveReviewers(['KEVIN'], people, false).values, ['Kevin']);
  assert.equal(matchesAssignee('u1', '李娜', people), true);
  assert.equal(matchesAssignee('Old Name', 'old name', people), true, 'stale assignments can still be removed');
});
