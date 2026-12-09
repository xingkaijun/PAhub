import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, readFileSync, writeFileSync, readdirSync, rmSync, existsSync, renameSync, cpSync } from 'node:fs';
import path from 'node:path';
import { randomUUID, createHash } from 'node:crypto';
import { openDatabase } from '../src/database.ts';
import { PcfStorage } from '../src/pcf-storage.ts';
import { PcfExchange } from '../src/pcf-exchange.ts';
import { migratePcfJson } from '../src/pcf-json-migration.ts';

function tree(dir: string): string {
  const rows: string[] = [];
  function walk(base: string) { for (const e of readdirSync(path.join(dir, base), { withFileTypes: true })) {
    const rel = path.join(base, e.name); if (e.isDirectory()) walk(rel);
    else rows.push(rel + ':' + createHash('sha256').update(readFileSync(path.join(dir, rel))).digest('hex'));
  } }
  walk(''); return rows.sort().join('\n');
}
import { legacyPcfFixture as fixture } from './fixtures/legacy-pcf.ts';

test('migration dry-run validates documents and snapshots without changing any supplied file', () => {
  const f = fixture(); try {
    const before = tree(f.dir), report = migratePcfJson({ dataDir: f.dir, dryRun: true });
    assert.equal(report.documents, 1); assert.equal(report.snapshots, 1); assert.equal(report.toVersion, 2);
    assert.equal(report.status, 'would-migrate'); assert.ok(report.jsonBytes < report.htmlBytes / 10);
    assert.equal(tree(f.dir), before); assert.deepEqual(readdirSync(f.parent), ['data']);
  } finally { f.cleanup(); }
});

test('migration preserves exact JSON, revision, history manifest, HTML exchange and whole-directory backup', () => {
  const f = fixture(); try {
    const before = tree(f.dir); assert.throws(() => migratePcfJson({ dataDir: f.dir }), /Stop Hub/);
    const report = migratePcfJson({ dataDir: f.dir, hubStopped: true });
    assert.equal(tree(report.fullBackup), before); assert.equal(report.documents, 1); assert.equal(report.snapshots, 1);
    assert.equal(readFileSync(path.join(report.htmlBackup, f.p, f.d + '.html'), 'utf8'), f.html);
    const db = openDatabase(path.join(f.dir, 'papc.db'));
    try {
      assert.equal(db.prepare('PRAGMA user_version').get()!.user_version, 2);
      const storage = new PcfStorage(db, f.dir);
      assert.deepEqual(storage.load(f.p, f.d).data, f.data);
      assert.equal(storage.meta(f.p, f.d).file_path, 'pcf/' + f.p + '/' + f.d + '.json');
      const history = storage.history(f.p, f.d); assert.equal(history.length, 1); assert.ok(history[0].filename.endsWith('.json'));
      assert.deepEqual(JSON.parse(readFileSync(path.join(storage.historyDir(f.p, f.d), history[0].filename), 'utf8')), f.baseline);
      const m = JSON.parse(readFileSync(path.join(storage.historyDir(f.p, f.d), '.retention.json'), 'utf8')); assert.equal(m.filename, history[0].filename);
      assert.equal(readFileSync(path.join(f.dir, 'pcf', f.p, f.d, 'exports', 'baseline.html'), 'utf8'), f.html);
    } finally { db.close(); }
    const after = tree(f.dir); assert.equal(migratePcfJson({ dataDir: f.dir, hubStopped: true }).status, 'already-migrated'); assert.equal(tree(f.dir), after);
  } finally { f.cleanup(); }
});

test('invalid HTML or an index ahead of its document aborts before any writes', () => {
  const f = fixture(); try {
    const file = path.join(f.dir, 'pcf', f.p, f.d + '.html');
    writeFileSync(file, '<html>broken</html>'); const before = tree(f.dir);
    assert.throws(() => migratePcfJson({ dataDir: f.dir, hubStopped: true }), /pcf-data/); assert.equal(tree(f.dir), before);
    writeFileSync(file, f.html);
    const db = openDatabase(path.join(f.dir, 'papc.db')); db.exec('UPDATE pcf_index SET rev=999'); db.close();
    const indexed = tree(f.dir); assert.throws(() => migratePcfJson({ dataDir: f.dir, hubStopped: true }), /Index ahead/); assert.equal(tree(f.dir), indexed);
  } finally { f.cleanup(); }
});

test('failed final index update rolls back installed JSON and leaves the HTML directory usable', () => {
  const f = fixture(); try {
    const db = openDatabase(path.join(f.dir, 'papc.db'));
    db.exec("CREATE TRIGGER reject_json BEFORE UPDATE OF file_path ON pcf_index WHEN NEW.file_path LIKE '%.json' BEGIN SELECT RAISE(ABORT,'simulated JSON index failure'); END");
    db.close();
    assert.throws(() => migratePcfJson({ dataDir: f.dir, hubStopped: true }), /simulated JSON index failure/);
    assert.equal(readFileSync(path.join(f.dir, 'pcf', f.p, f.d + '.html'), 'utf8'), f.html);
    assert.equal(existsSync(path.join(f.dir, 'pcf', f.p, f.d + '.json')), false);
    assert.equal(existsSync(path.join(f.dir, '.pcf-json-migration.json')), false);
    const reopened = openDatabase(path.join(f.dir, 'papc.db'));
    try {
      assert.equal(reopened.prepare('PRAGMA user_version').get()!.user_version, 1);
      assert.equal(reopened.prepare('SELECT file_path FROM pcf_index').get()!.file_path, 'pcf/' + f.p + '/' + f.d + '.html');
    } finally { reopened.close(); }
  } finally { f.cleanup(); }
});

test('future database version leaves interrupted migration directories and journal untouched', () => {
  const f = fixture(); try {
    const stageName = '.pcf-json-stage-' + randomUUID(), backupName = 'pcf-html-backup-test-' + randomUUID();
    mkdirSync(path.join(f.dir, stageName)); writeFileSync(path.join(f.dir, stageName, 'keep.txt'), 'KEEP');
    writeFileSync(path.join(f.dir, '.pcf-json-migration.json'), JSON.stringify({ stage: stageName, htmlBackup: backupName }));
    const db = openDatabase(path.join(f.dir, 'papc.db')); db.exec('PRAGMA user_version=3'); db.close();
    const before = tree(f.dir);
    assert.throws(() => migratePcfJson({ dataDir: f.dir, hubStopped: true }), /newer/);
    assert.equal(tree(f.dir), before);
  } finally { f.cleanup(); }
});

test('interrupted directory installation rolls back to HTML before retrying conversion', () => {
  const f = fixture(); try {
    const base = path.join(f.dir, 'pcf'), backupName = 'pcf-html-backup-test-' + randomUUID(), stageName = '.pcf-json-stage-' + randomUUID();
    cpSync(base, path.join(f.dir, stageName), { recursive: true }); renameSync(base, path.join(f.dir, backupName)); renameSync(path.join(f.dir, stageName), base);
    rmSync(path.join(base, f.p, f.d + '.html'));
    writeFileSync(path.join(f.dir, '.pcf-json-migration.json'), JSON.stringify({ stage: stageName, htmlBackup: backupName }));
    assert.throws(() => migratePcfJson({ dataDir: f.dir, dryRun: true }), /interrupted/);
    const report = migratePcfJson({ dataDir: f.dir, hubStopped: true }); assert.equal(report.recovered, true); assert.equal(report.documents, 1);
    assert.deepEqual(JSON.parse(readFileSync(path.join(base, f.p, f.d + '.json'), 'utf8')), f.data);
    assert.equal(existsSync(path.join(f.dir, '.pcf-json-migration.json')), false);
  } finally { f.cleanup(); }
});

test('the startup backup preserves the signing key needed when restoring a Builder baseline', () => {
  const f = fixture(), actor = { clientId: 'test', clientName: 'Test', ip: '127.0.0.1' };
  try {
    const db = openDatabase(path.join(f.dir, 'papc.db'));
    let html: string;
    try {
      const exchange = new PcfExchange(new PcfStorage(db, f.dir));
      const record = exchange.create(f.p, f.d, actor);
      html = exchange.download(f.p, f.d, record.exportId).html;
      assert.equal(exchange.preview(f.p, f.d, { html }).ownerTampered, false);
    } finally { db.close(); }
    const report = migratePcfJson({ dataDir: f.dir, hubStopped: true, backupInsideDataDir: true });
    assert.deepEqual(readFileSync(path.join(report.fullBackup, '.pcf-export-key')), readFileSync(path.join(f.dir, '.pcf-export-key')));
    const restored = openDatabase(path.join(report.fullBackup, 'papc.db'));
    try {
      const exchange = new PcfExchange(new PcfStorage(restored, report.fullBackup));
      assert.equal(exchange.preview(f.p, f.d, { html }).ownerTampered, false);
    } finally { restored.close(); }
  } finally { f.cleanup(); }
});

test('preflight checks the revision and identity of already-JSON documents in mixed directories', () => {
  const f = fixture(), actor = { clientId: 'test', clientName: 'Test', ip: '127.0.0.1' }, drawing = 'dwg-004';
  const dbPath = path.join(f.dir, 'papc.db');
  try {
    const db = openDatabase(dbPath);
    try {
      const storage = new PcfStorage(db, f.dir);
      storage.create(f.p, drawing, actor);
      db.prepare('UPDATE pcf_index SET rev=50 WHERE drawing_id=?').run(drawing);
    } finally { db.close(); }
    assert.throws(() => migratePcfJson({ dataDir: f.dir, dryRun: true }), /Index ahead of PCF file/);
    assert.throws(() => migratePcfJson({ dataDir: f.dir, hubStopped: true }), /Index ahead of PCF file/);
    const updated = openDatabase(dbPath);
    try {
      updated.prepare("UPDATE pcf_index SET rev=1,document_id='other' WHERE drawing_id=?").run(drawing);
    } finally { updated.close(); }
    assert.throws(() => migratePcfJson({ dataDir: f.dir, dryRun: true }), /Indexed PCF documentId mismatch/);
    assert.ok(existsSync(path.join(f.dir, 'pcf', f.p, f.d + '.html')));
  } finally { f.cleanup(); }
});
