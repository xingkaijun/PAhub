import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { openDatabase } from '../src/database.ts';
import { getProjectList } from '../src/project-read.ts';

test('project list carries live drawing and approved counts for the Project Access Hall', async () => {
  const directory = await mkdtemp(path.join(tmpdir(), 'pahub-project-list-'));
  const db = openDatabase(path.join(directory, 'papc.db'));
  try {
    db.exec(`INSERT INTO projects(id,name) VALUES ('a','Alpha'),('b','Bravo');
      INSERT INTO drawings(id,project_id,status) VALUES ('1','a','Approved'),('2','a','Reviewing'),('3','a','Approved'),('4','a','Approved');
      UPDATE drawings SET _deleted=1 WHERE id='4';`);
    const list = getProjectList(db) as any[];
    assert.deepEqual(list.map(p => [p.id, p.drawingCount, p.approvedCount]), [['a', 3, 2], ['b', 0, 0]]);
  } finally { db.close(); await rm(directory, { recursive: true, force: true }); }
});
