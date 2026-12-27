import test from 'node:test';
import assert from 'node:assert/strict';
import { parseBulkLoadText } from '../../lib/bulk-load';
import { csvCell } from '../../lib/tracker-csv';

test('Bulk Load ignores a pasted column header, but only on the first line', () => {
  for (const header of ['ID\tDrawing No\tDiscipline\tTitle', '编号,图号,专业,图名', '\uFEFFNo.,Drawing Number,Discipline,Drawing Title']) {
    const result = parseBulkLoadText(header + '\nH1,DWG-H1,Hull,Plan');
    assert.equal(result.headerSkipped, true, header);
    assert.deepEqual(result.rows.map(row => row.customId), ['H1']);
  }
  const data = parseBulkLoadText('1,DWG-1,Hull,Title\nID,Drawing No,Discipline,Title');
  assert.equal(data.headerSkipped, false);
  assert.equal(data.rows.length, 2);
});

test('CSV cells cannot run as spreadsheet formulas', () => {
  for (const value of ['=1+1', '+SUM(A1)', '-2+1', '@cmd', '  =1']) assert.ok(csvCell(value).startsWith("'"), value);
  assert.equal(csvCell('-'), '-');
  assert.equal(csvCell(-3), '-3');
  assert.equal(csvCell('PG-01'), 'PG-01');
});
