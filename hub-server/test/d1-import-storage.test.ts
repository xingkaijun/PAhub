import test from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { mkdtempSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { tmpdir } from 'node:os';
import { importData } from '../src/importer.ts';

test('legacy SQL import publishes one valid database and retains its snapshots backup outside staging', async () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'pahub-d1-snapshots-'));
  try {
    const source = path.join(dir, 'legacy.sql'), dest = path.join(dir, 'papc.db');
    writeFileSync(source, "CREATE TABLE snapshots(id TEXT PRIMARY KEY); INSERT INTO snapshots VALUES ('prior');");
    assert.deepEqual(await importData(source, dest), { audit_log: 0, drawings: 0, projects: 0 });
    assert.equal(readdirSync(dir).some(name => name.startsWith('.pahub-import-')), false);
    const db = new DatabaseSync(dest), backups = path.join(dir, 'backups');
    const backupsFound = readdirSync(backups);
    try {
      assert.equal(db.prepare('PRAGMA integrity_check').get()!.integrity_check, 'ok');
      assert.equal(db.prepare("SELECT 1 FROM sqlite_master WHERE name='snapshots'").get(), undefined);
      assert.equal(backupsFound.length, 1);
      const backup = new DatabaseSync(path.join(backups, backupsFound[0]));
      try { assert.equal(backup.prepare('SELECT id FROM snapshots').get()!.id, 'prior'); }
      finally { backup.close(); }
    } finally { db.close(); }
    await assert.rejects(importData(source, dest), /Refusing to overwrite/);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});
