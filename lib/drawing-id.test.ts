import test from 'node:test';
import assert from 'node:assert/strict';
import { findBulkDuplicateCustomIds, findDuplicateCustomId, resolveCustomIdCommit, revertDuplicateCustomIds } from './drawing-id';

const drawings = [
  { id: 'a', customId: '001', drawingNo: 'DWG-A' },
  { id: 'b', customId: '005', drawingNo: 'DWG-B' },
  { id: 'c', customId: '', drawingNo: 'DWG-C' },
];

test('duplicate lookup ignores case, whitespace, blanks and the drawing itself', () => {
  assert.equal(findDuplicateCustomId(drawings, 'b', ' 001 ')?.id, 'a');
  assert.equal(findDuplicateCustomId(drawings, 'a', '001'), null);
  assert.equal(findDuplicateCustomId(drawings, 'b', ''), null);
  assert.deepEqual(
    findBulkDuplicateCustomIds(drawings, [{ customId: '005' }, { customId: 'x' }, { customId: 'X ' }]),
    { duplicateInExisting: ['005'], duplicateInBatch: ['X'] },
  );
});

test('ID draft is written once on commit and never as a half-typed or conflicting value', () => {
  // typing 005 -> "" -> "0" -> "00" -> "001": only the final value is judged
  assert.equal(resolveCustomIdCommit(drawings, 'b', '001', '005').action, 'reject');
  assert.deepEqual(resolveCustomIdCommit(drawings, 'b', ' 007 ', '005'), { action: 'commit', value: '007' });
  assert.deepEqual(resolveCustomIdCommit(drawings, 'b', '005 ', '005'), { action: 'none' });
  assert.deepEqual(resolveCustomIdCommit(drawings, 'b', '', '005'), { action: 'commit', value: '' });
});

test('server duplicate rejection reverts only the ID and keeps the other edits queued', () => {
  const local = [
    { id: 'a', customId: '001' },
    { id: 'b', customId: '001', title: 'New title' },
    { id: 'd', customId: '001' },
    { id: 'e', customId: '002', title: 'Other edit' },
  ];
  const fields = { b: new Set(['customId', 'title']), d: new Set(['customId']), e: new Set(['title']) };
  const base = {
    b: { rev: 'r1', values: { customId: '005', title: 'Old title' } },
    d: { rev: 'r2', values: { customId: null } },
    e: { rev: 'r3', values: { title: 'Old' } },
  };
  const result = revertDuplicateCustomIds(local, new Set(['b', 'd', 'e']), fields, base, ['b', 'd']);
  assert.deepEqual(result.reverted, ['b', 'd']);
  assert.deepEqual(result.unresolved, []);
  assert.equal(result.drawings.find(d => d.id === 'b')?.customId, '005');
  assert.equal(result.drawings.find(d => d.id === 'b')?.title, 'New title');
  assert.equal(result.drawings.find(d => d.id === 'd')?.customId, '');
  assert.deepEqual([...result.dirtyIds].sort(), ['b', 'e']);
  assert.deepEqual([...result.dirtyFields.b], ['title']);
  assert.equal(result.dirtyFields.d, undefined);
  assert.deepEqual(result.dirtyBase.b, { rev: 'r1', values: { title: 'Old title' } });
  // inputs are not mutated
  assert.equal(local[1].customId, '001');
  assert.deepEqual([...fields.b].sort(), ['customId', 'title']);
});

test('a duplicate with no recorded original stays dirty and is reported as unresolved', () => {
  const result = revertDuplicateCustomIds([{ id: 'n', customId: '001' }], new Set(['n']), { n: new Set(['customId']) }, {}, ['n']);
  assert.deepEqual(result.reverted, []);
  assert.deepEqual(result.unresolved, ['n']);
  assert.equal(result.drawings[0].customId, '001');
  assert.ok(result.dirtyIds.has('n'));
});
