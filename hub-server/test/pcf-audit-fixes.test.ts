import test from 'node:test';
import { DatabaseSync } from 'node:sqlite';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { inflateRawSync } from 'node:zlib';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { createHub } from '../src/app.ts';
import { ROOT_DIR } from '../src/config.ts';
import { initializeSchema, migrationSql } from '../src/database.ts';
import { parseHTML, replaceData } from '../src/pcf-storage.ts';
import { blankContent } from '../src/pcf-model.ts';

const projectId = 'proj-test-001';
const drawingId = 'dwg-005';
const endpoint = '/api/pcf/' + projectId + '/' + drawingId + '/';

async function fixture(run: (hub: Awaited<ReturnType<typeof createHub>>, api: (suffix: string, method?: string, body?: unknown, base?: string) => Promise<any>) => Promise<void>) {
  const dir = await mkdtemp(path.join(tmpdir(), 'pcf-audit-fixes-'));
  const env = { PORT: '0', PAHUB_DATA_DIR: dir, PAPC_DB_PATH: path.join(dir, 'test.db'), AUTH_MODE: 'legacy', PAHUB_BASIC_AUTH: '', API_TOKEN: '', ADMIN_PASSWORD: '' };
  const prior = new Map(Object.keys(env).map(key => [key, process.env[key]]));
  Object.assign(process.env, env);
  let hub: Awaited<ReturnType<typeof createHub>> | undefined;
  try {
    hub = await createHub({ host: '127.0.0.1', middleware: (_, res) => res.end() });
    hub.db.exec(await readFile(path.join(ROOT_DIR, 'hub-server/test/fixtures/seed-test-data.sql'), 'utf8'));
    const origin = 'http://127.0.0.1:' + hub.port;
    await run(hub, async (suffix, method = 'GET', body, base = endpoint) => {
      const response = await fetch(origin + base + suffix, {
        method, headers: { 'Content-Type': 'application/json' }, body: body === undefined ? undefined : JSON.stringify(body),
      });
      if (response.headers.get('content-type')?.includes('application/zip')) return { status: response.status, zip: new Uint8Array(await response.arrayBuffer()) };
      const raw = await response.text();
      assert.equal(response.status, 200, suffix + ': ' + raw.slice(0, 300));
      return response.headers.get('content-type')?.includes('json') ? JSON.parse(raw) : raw;
    });
  } finally {
    await hub?.close();
    for (const [key, value] of prior) if (value === undefined) delete process.env[key]; else process.env[key] = value;
    await rm(dir, { recursive: true, force: true });
  }
}

test('a restored PCF opinion survives round-trip import; genuinely deleted records remain deleted', async () => fixture(async (hub, api) => {
  await api('create', 'POST', {});
  let live = await api('data');
  const sendOps = async (clientId: string, ops: any[]) => {
    live = await api('ops', 'POST', { clientId, baseRev: live.rev, ops });
    assert.deepEqual(live.conflicts, []);
  };
  const checkRestored = async (simulateLegacyMarker: boolean) => {
    if (simulateLegacyMarker) {
      const { readFileSync, writeFileSync } = await import('node:fs');
      const file = hub.pcf.storage.file(projectId, drawingId);
      const doc = JSON.parse(readFileSync(file, 'utf8'));
      doc.hub.tombstones.push({ id: 'c-restored', type: 'comment', parentId: null, clock: 3 }, { id: 'r-restored', type: 'round', parentId: 'c-restored', clock: 3 });
      writeFileSync(file, JSON.stringify(doc));
    }
    const exp = await api('exports', 'POST', { mode: 'complete' });
    const json = await api('exports/' + exp.exportId + '/download?format=json');
    assert.deepEqual(json.comments.map((c: any) => c.id), ['c-restored']);
    const preview = await api('imports', 'POST', { step: 'preview', json });
    assert.deepEqual(preview.conflicts, []);
    await api('imports', 'POST', { step: 'apply', json, previewToken: preview.previewToken, batchId: randomUUID(), choices: {} });
    live = await api('data');
    assert.deepEqual(live.data.comments.map((c: any) => c.id), ['c-restored']);
    assert.equal(live.data.comments[0].rounds[0].id, 'r-restored');
    assert.ok(live.data.hub.tombstones.some((t: any) => t.id === 'c-gone'));
    assert.ok(!live.data.hub.tombstones.some((t: any) => ['c-restored', 'r-restored'].includes(t.id)));
  };

  await sendOps('author', [{ type: 'comment.add', id: 'c-restored', roundIdNew: 'r-restored' }]);
  const before = live.rev;
  await sendOps('editor', [{ type: 'record.delete', commentId: 'c-restored', deleteId: 'd-one', baseRev: live.data.hub.entities['comment:c-restored:record'].rev }]);
  await sendOps('author', [{ type: 'comment.add', id: 'c-gone', roundIdNew: 'r-gone' }]);
  live = await api('history/' + before + '/restore', 'POST', { baseRev: live.rev, clientId: 'restorer' });
  assert.deepEqual(live.data.comments.map((c: any) => c.id), ['c-restored']);
  assert.ok(!live.data.hub.tombstones.some((t: any) => t.id === 'c-restored'));
  await checkRestored(false);
  await checkRestored(true);
}));

const projectPcf = '/api/pcf/' + projectId + '/';
const project = '/api/projects/' + projectId;
const drawingStatus = '/drawings/' + drawingId + '/status';

test('old-round replies are merged without ending the waiting cycle for the latest Builder dispatch', async () => fixture(async (hub, api) => {
  await api('create', 'POST', {});
  let live = await api('data');
  const ops = async (ops: any[]) => {
    live = await api('ops', 'POST', { clientId: 'owner', baseRev: live.rev, ops });
    assert.deepEqual(live.conflicts, []);
  };
  await ops([{ type: 'comment.add', id: 'c1', roundIdNew: 'r-old' }]);
  const old = await api('exports', 'POST', { markWaitingReply: true });
  assert.equal(old.drawingStatus, 'Waiting Reply');
  await api(drawingStatus, 'POST', { status: 'Reviewing' }, project);
  live = await api('data');
  await ops([{ type: 'round.add', commentId: 'c1', id: 'r-current', number: live.data.project.currentRound, baseRev: live.data.hub.entities['comment:c1:record'].rev }]);
  const current = await api('exports', 'POST', { markWaitingReply: true });
  assert.equal(current.drawingStatus, 'Waiting Reply');
  assert.equal(current.round, old.round + 1);
  const pending = async () => (await api('exports/pending', 'GET', undefined, projectPcf)).find((x: any) => x.drawingId === drawingId);
  const state = () => hub.db.prepare('SELECT status,current_round,review_deadline FROM drawings WHERE project_id=? AND id=?').get(projectId, drawingId);
  const awaiting = state();
  const importReply = async (exportId: string, roundId: string, text: string) => {
    const original = await api('exports/' + exportId + '/download');
    const data = parseHTML(original);
    data.comments[0].rounds.find((r: any) => r.id === roundId).reply = { ...blankContent(), text, html: text };
    const html = replaceData(original, data), preview = await api('imports', 'POST', { step: 'preview', html });
    assert.deepEqual(preview.conflicts, []);
    return api('imports', 'POST', { step: 'apply', html, previewToken: preview.previewToken, batchId: randomUUID(), choices: {} });
  };
  const archived = await importReply(old.exportId, 'r-old', 'Previous-round reply');
  assert.equal(archived.data.comments[0].rounds[0].reply.text, 'Previous-round reply');
  assert.deepEqual(state(), awaiting, 'historical reply may not change current round, status or deadline');
  assert.equal((await pending()).exportId, current.exportId);
  const answered = await importReply(current.exportId, 'r-current', 'Current reply');
  assert.equal(answered.data.comments[0].rounds[1].reply.text, 'Current reply');
  assert.equal(state()?.status, 'Reviewing');
  assert.equal(await pending(), undefined);
}));

test('internal complete exports do not replace waiting Builder exports', async () => fixture(async (hub, api) => {
  await api('create', 'POST', {});
  const builder = await api('exports', 'POST', { markWaitingReply: true, clientId: 'owner', clientName: 'Builder issuer' });
  const stamp = new Date(Date.now() - 10 * 86400000 - 60000).toISOString();
  hub.db.prepare('UPDATE pcf_exports SET exported_at=? WHERE export_id=?').run(stamp, builder.exportId);
  await api('download?format=json');
  const complete = await api('exports', 'POST', { mode: 'complete', clientId: 'backup', clientName: 'Offline backup' });
  const pending = (await api('exports/pending', 'GET', undefined, projectPcf)).find((x: any) => x.drawingId === drawingId);
  assert.equal(pending.exportId, builder.exportId);
  assert.equal(pending.exportedBy, 'Builder issuer');
  assert.equal(pending.daysWaiting, 10);
  const records = await api('exports');
  assert.equal(records.find((x: any) => x.export_id === builder.exportId).export_mode, 'builder');
  assert.equal(records.find((x: any) => x.export_id === complete.exportId).export_mode, 'complete');
}));

test('opening a legacy database recognizes old complete-copy names without marking Builder files or upgrading the PCF file-store version', () => {
  const db = new DatabaseSync(':memory:');
  try {
    db.exec(migrationSql('001_schema.sql'));
    db.exec('PRAGMA user_version=1');
    const insert = db.prepare("INSERT INTO pcf_exports VALUES(?, 'p','d','doc',1,1,'2026-10-01','tester','','exported',?,'file')");
    insert.run('historical-complete', 'D_A_PCF_2026-10-01_complete.html');
    insert.run('builder', 'D_complete_Z_PCF_2026-10-01.html');
    insert.run('different-legacy', 'D_A_PCF_complete.html');
    initializeSchema(db);
    // An older Hub can still use its unchanged positional INSERT after rollback.
    insert.run('complete-written-by-old-hub', 'D_Z_PCF_2026-10-02_complete.html');
    initializeSchema(db);
    assert.equal(db.prepare('PRAGMA user_version').get()?.user_version, 1);
    const result = db.prepare('SELECT export_id FROM pcf_complete_exports ORDER BY export_id').all().map(x => x.export_id);
    assert.deepEqual(result, ['complete-written-by-old-hub', 'historical-complete']);
  } finally { db.close(); }
});

// ZIP re-generation may use a new DOS timestamp. Compare actual filenames and payloads.
function archiveEntries(archive: Uint8Array) {
  const bytes = Buffer.from(archive);
  const entries = new Map<string, Buffer>();
  let offset = 0;
  while (bytes.readUInt32LE(offset) === 0x04034b50) {
    assert.equal(bytes.readUInt16LE(offset + 8), 8);
    const size = bytes.readUInt32LE(offset + 18);
    const nameStart = offset + 30;
    const nameEnd = nameStart + bytes.readUInt16LE(offset + 26);
    const dataStart = nameEnd + bytes.readUInt16LE(offset + 28);
    const data = inflateRawSync(bytes.subarray(dataStart, dataStart + size));
    assert.equal(data.length, bytes.readUInt32LE(offset + 22));
    entries.set(bytes.subarray(nameStart, nameEnd).toString('utf8'), data);
    offset = dataStart + size;
  }
  assert.equal(bytes.readUInt32LE(offset), 0x02014b50, 'expected the central directory');
  return entries;
}

test('already-issued batch remains downloadable after removing a drawing from the live project', async () => fixture(async (hub, api) => {
  const secondDrawing = 'dwg-006';
  await api('create', 'POST', {});
  await api(secondDrawing + '/create', 'POST', {}, projectPcf);
  const batch = { batchId: randomUUID(), drawingIds: [drawingId, secondDrawing] };
  const issued = await api('exports/batch', 'POST', batch, projectPcf);
  assert.equal(issued.status, 200);
  assert.ok(issued.zip.byteLength > 100);
  const getDrawings = async () => (await api('', 'POST', {}, project)).drawings as Array<{ id: string; rev: string }>;
  const current = (await getDrawings()).find(d => d.id === drawingId);
  assert.ok(current?.rev, 'deletion uses the server revision the user reviewed');
  await api('', 'PATCH', { deletedDrawingIds: [drawingId], deletedDrawingRevisions: { [drawingId]: current.rev } }, project);
  const remaining = await getDrawings();
  assert.ok(!remaining.some(d => d.id === drawingId), 'drawing was removed from the live list');
  assert.ok(remaining.some(d => d.id === secondDrawing), 'the other drawing remains live');
  const listed = (await api('exports/batches', 'GET', undefined, projectPcf)).find((x: any) => x.batchId === batch.batchId);
  assert.equal(listed.exported, 2);
  const replay = await api('exports/batch', 'POST', { drawingIds: listed.drawingIds, batchId: listed.batchId }, projectPcf);
  assert.equal(replay.status, 200);
  assert.equal(replay.zip.byteLength, issued.zip.byteLength);
  const originalEntries = archiveEntries(issued.zip);
  assert.equal(originalEntries.size, 3, 'two drawing files and the manifest were issued');
  assert.ok(originalEntries.has('manifest.csv'));
  assert.deepEqual(archiveEntries(replay.zip), originalEntries, 'historical re-download keeps both drawings and exact manifest contents');
  assert.equal(hub.db.prepare('SELECT COUNT(*) AS n FROM pcf_exports').get()?.n, 2, 'replay must not create additional exports');
}));
