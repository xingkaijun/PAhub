import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { inflateRawSync } from 'node:zlib';
import type { DatabaseSync } from 'node:sqlite';
import { createHub } from '../src/app.ts';
import { createKjxTestSigner, createKjxVerifier } from '../src/kjx-auth-client.ts';
import { sendAllArchiveHash } from '../src/send-all.ts';

const P = 'proj-test-001';
const PUBLIC = 'https://pahub.kjxing.com';
const SEED = path.join(process.cwd(), 'hub-server/test/fixtures/seed-test-data.sql');
const ENV_KEYS = ['PORT', 'PAHUB_DATA_DIR', 'PAPC_DB_PATH', 'PAPC_DIST_DIR', 'AUTH_MODE', 'API_TOKEN', 'ADMIN_PASSWORD', 'PAHUB_BASIC_AUTH', 'ALLOW_CORS_ORIGIN', 'PAHUB_PUBLIC_ORIGIN', 'PCF_GRANT_SECRET'];
type Hub = Awaited<ReturnType<typeof createHub>>;

function unzip(buffer: Buffer) {
  const entries = new Map<string, Buffer>();
  let offset = 0;
  while (buffer.readUInt32LE(offset) === 0x04034b50) {
    const size = buffer.readUInt32LE(offset + 18), nameSize = buffer.readUInt16LE(offset + 26), extra = buffer.readUInt16LE(offset + 28);
    const name = buffer.subarray(offset + 30, offset + 30 + nameSize).toString('utf8'), start = offset + 30 + nameSize + extra;
    entries.set(name, inflateRawSync(buffer.subarray(start, start + size)));
    offset = start + size;
  }
  return entries;
}

function manifestRows(entries: Map<string, Buffer>): Array<Record<string, string>> {
  const lines = entries.get('manifest.csv')!.toString('utf8').replace(/^\uFEFF/, '').trim().split(/\r?\n/);
  const header = lines[0].split(',');
  return lines.slice(1).map(line => {
    const cells = line.split(',');
    const row: Record<string, string> = {};
    header.forEach((key, index) => { row[key] = cells[index]; });
    // The CSV has no drawingId column; these fixtures use the drawing id as drawingNo.
    row.drawingId = row.drawingNo;
    return row;
  });
}

const makeIds = (prefix: string, count: number) => Array.from({ length: count }, (_, index) => prefix + String(index + 1).padStart(3, '0'));

function addReady(db: DatabaseSync, specs: Array<{ id: string; assignees?: string[]; approved?: boolean; round?: string; done?: boolean; doneAt?: string | null }>) {
  const insertDrawing = db.prepare("INSERT INTO drawings(id,project_id,custom_id,drawing_no,discipline,title,status,version,current_round,review_deadline) VALUES(?,?,?,?,'Structure',?,'Reviewing','A',?,NULL)");
  const insertAssignee = db.prepare('INSERT INTO drawing_assignees(drawing_id,reviewer_id) VALUES(?,?)');
  const insertTracker = db.prepare('INSERT INTO review_tracker(project_id,drawing_id,raw_drawing_ref,reviewer_id,done,done_at) VALUES(?,?,?,?,?,?)');
  db.exec('BEGIN');
  try {
    for (const spec of specs) {
      insertDrawing.run(spec.id, P, spec.id, spec.id, spec.id, spec.round ?? 'A');
      for (const person of spec.assignees ?? ['engineer_b']) {
        insertAssignee.run(spec.id, person);
        insertTracker.run(P, spec.id, spec.id, person, spec.done === false ? 0 : 1, spec.done === false ? null : (spec.doneAt ?? '2026-01-02T03:04:05.000Z'));
      }
      if (spec.approved) insertTracker.run(P, spec.id, spec.id, '__approved__', 1, '2026-01-02T03:04:06.000Z');
    }
    db.exec('COMMIT');
  } catch (error) { db.exec('ROLLBACK'); throw error; }
}

async function sendAllRows(getJson: (url: string) => Promise<any>, ids: string[]) {
  const { drawings, reviewTracker } = await getJson('/api/projects/' + P + '/drawings?ids=' + ids.join(','));
  const byId = new Map(drawings.map((drawing: any) => [String(drawing.id), drawing]));
  return ids.map(id => {
    const drawing: any = byId.get(id);
    assert.ok(drawing, 'drawing should be visible: ' + id);
    return { id, rev: String(drawing.rev), currentRound: String(drawing.currentRound), approved: Boolean(reviewTracker[id]?.__approved__?.done) };
  });
}

async function legacyFixture(password = '') {
  const previous = Object.fromEntries(ENV_KEYS.map(key => [key, process.env[key]]));
  const dir = await mkdtemp(path.join(tmpdir(), 'pahub-send-all-commit-'));
  Object.assign(process.env, { PORT: '0', PAHUB_DATA_DIR: dir, PAPC_DB_PATH: path.join(dir, 'papc.db'), PAPC_DIST_DIR: path.join(process.cwd(), 'dist'), AUTH_MODE: 'legacy', API_TOKEN: '', ADMIN_PASSWORD: password, PAHUB_BASIC_AUTH: '', ALLOW_CORS_ORIGIN: '', PAHUB_PUBLIC_ORIGIN: '' });
  delete process.env.PCF_GRANT_SECRET;
  let hub: Hub = await createHub();
  hub.db.exec(await readFile(SEED, 'utf8'));
  let origin = 'http://127.0.0.1:' + hub.port, cookie = '';
  const headers = () => ({ 'Content-Type': 'application/json', ...(cookie ? { Cookie: cookie } : {}) });
  const login = async () => {
    const response = await fetch(origin + '/api/session', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ password }) });
    assert.equal(response.status, 200);
    cookie = (response.headers.get('set-cookie') || '').split(';')[0];
  };
  const get = (url: string) => fetch(origin + url, { headers: headers() });
  const post = (url: string, body: unknown) => fetch(origin + url, { method: 'POST', headers: headers(), body: JSON.stringify(body) });
  const patch = (url: string, body: unknown) => fetch(origin + url, { method: 'PATCH', headers: headers(), body: JSON.stringify(body) });
  const restart = async () => { await hub.close(); hub = await createHub(); origin = 'http://127.0.0.1:' + hub.port; cookie = ''; await login(); };
  const cleanup = async () => {
    await hub.close();
    for (const [key, value] of Object.entries(previous)) { if (value === undefined) delete process.env[key]; else process.env[key] = value; }
    await rm(dir, { recursive: true, force: true });
  };
  return { get hub() { return hub; }, get db() { return hub.db; }, get origin() { return origin; }, get, post, patch, login, restart, cleanup };
}

async function kjxFixture() {
  const previous = Object.fromEntries(ENV_KEYS.map(key => [key, process.env[key]]));
  const dir = await mkdtemp(path.join(tmpdir(), 'pahub-send-all-kjx-'));
  Object.assign(process.env, { PORT: '0', PAHUB_DATA_DIR: dir, PAPC_DB_PATH: path.join(dir, 'papc.db'), PAPC_DIST_DIR: path.join(process.cwd(), 'dist'), AUTH_MODE: 'kjx', API_TOKEN: '', ADMIN_PASSWORD: '', PAHUB_BASIC_AUTH: '', ALLOW_CORS_ORIGIN: '', PAHUB_PUBLIC_ORIGIN: PUBLIC });
  delete process.env.PCF_GRANT_SECRET;
  const signer = createKjxTestSigner();
  const verifier = createKjxVerifier({ jwksUrl: 'http://kjx.test/jwks', issuer: 'https://auth.kjxing.com', audience: 'pahub', fetch: signer.fetch });
  const hub = await createHub({ verifier });
  hub.db.exec(await readFile(SEED, 'utf8'));
  const origin = 'http://127.0.0.1:' + hub.port;
  const request = (url: string, init: { method?: string; sub: string; role: string; body?: unknown } = { sub: 'manager1', role: 'manager' }) => {
    const headers = new Headers({ 'Content-Type': 'application/json' });
    headers.set('X-Auth-Token', signer.signUser('pahub', { sub: init.sub, username: init.sub, name: 'Test ' + init.sub, role: init.role }));
    if (!['GET', 'HEAD'].includes(init.method ?? 'GET')) headers.set('Origin', PUBLIC);
    return fetch(origin + url, { method: init.method ?? 'GET', headers, body: init.body === undefined ? undefined : JSON.stringify(init.body) });
  };
  const cleanup = async () => {
    await hub.close();
    for (const [key, value] of Object.entries(previous)) { if (value === undefined) delete process.env[key]; else process.env[key] = value; }
    await rm(dir, { recursive: true, force: true });
  };
  return { hub, db: hub.db, origin, request, cleanup };
}
test('legacy Send All commit: selected rows move by APR, clear all checks, replay idempotently and pack the same batch', async () => {
  const f = await legacyFixture('send-all-admin');
  try {
    // Anonymous legacy callers are refused before any work.
    const anonymous = await f.post('/api/projects/' + P + '/send-all', { batchId: randomUUID(), rows: [] });
    assert.equal(anonymous.status, 403);
    await f.login();
    addReady(f.db, [
      { id: 'ready-apr', assignees: ['engineer_a', 'senior_eng_c'], approved: true },
      { id: 'ready-plain', assignees: ['engineer_b'] },
    ]);
    const ids = ['ready-apr', 'ready-plain'];
    const rows = await sendAllRows(url => f.get(url).then(response => response.json()), ids);
    assert.deepEqual(rows.map(row => row.approved), [true, false]);
    const events: Array<[string, string[]]> = [];
    const realtime = f.hub.pcf.realtime, originalChanged = realtime.projectChanged.bind(realtime);
    realtime.projectChanged = (project: string, drawingId: string, fields: string[]) => { events.push([drawingId, fields]); return originalChanged(project, drawingId, fields); };
    const before = Object.fromEntries(rows.map(row => [row.id, row.rev]));
    const batchId = randomUUID();
    const response = await f.post('/api/projects/' + P + '/send-all', { batchId, rows });
    assert.equal(response.status, 200, await response.clone().text());
    const body: any = await response.json();
    assert.equal(body.success, true);
    assert.deepEqual(body.drawings.map((drawing: any) => [drawing.id, drawing.status]), [['ready-apr', 'Approved'], ['ready-plain', 'Waiting Reply']]);
    assert.deepEqual(body.drawings.map((drawing: any) => drawing.id), ids, 'response rows follow request order');
    for (const drawing of body.drawings) {
      assert.notEqual(drawing.rev, before[drawing.id], 'rev changes with the committed state');
      assert.equal(drawing.currentRound, 'A');
      assert.match(drawing.statusHistory.at(-1).content, /^Status: Reviewing -> (Approved|Waiting Reply)$/);
    }
    assert.deepEqual(Object.keys(body.reviewTracker).sort(), [...ids].sort(), 'only selected rows are returned');
    assert.deepEqual(body.reviewTracker['ready-apr'], {
      __approved__: { done: 0, doneAt: null }, engineer_a: { done: 0, doneAt: null }, senior_eng_c: { done: 0, doneAt: null },
    });
    assert.deepEqual(body.reviewTracker['ready-plain'], { engineer_b: { done: 0, doneAt: null } });
    // Selected rows advanced and every check/time (including APR) was cleared; unrelated seed rows stayed as they were.
    assert.equal(f.db.prepare("SELECT status FROM drawings WHERE id='ready-apr'").get()!.status, 'Approved');
    assert.equal(f.db.prepare("SELECT status FROM drawings WHERE id='ready-plain'").get()!.status, 'Waiting Reply');
    assert.equal(Number(f.db.prepare("SELECT COUNT(*) AS n FROM review_tracker WHERE drawing_id IN ('ready-apr','ready-plain') AND (done!=0 OR done_at IS NOT NULL)").get()!.n), 0);
    assert.equal(f.db.prepare("SELECT status FROM drawings WHERE id='dwg-005'").get()!.status, 'Reviewing');
    const untouched: any = f.db.prepare("SELECT done,done_at FROM review_tracker WHERE drawing_id='dwg-005' AND reviewer_id='engineer_a'").get();
    assert.equal(Number(untouched.done), 1);
    assert.ok(untouched.done_at);
    // Commit-time notifications only mention the selected drawings, for status and cleared checks.
    assert.deepEqual(events.map(([id]) => id).sort(), [...ids, ...ids].sort());
    assert.ok(events.some(([, fields]) => fields.includes('status')));
    assert.ok(events.some(([, fields]) => fields.includes('reviewTracker')));
    // The persistent receipt carries the operator, original request and original result.
    const receipt: any = f.db.prepare("SELECT * FROM audit_log WHERE table_name='send_all' AND row_id=?").get(batchId);
    assert.equal(receipt.action, 'COMMIT');
    assert.equal(receipt.actor_id, null);
    assert.deepEqual(JSON.parse(receipt.detail).rows, rows);
    assert.deepEqual(JSON.parse(receipt.detail).result, body);
    const statusAudit: any = f.db.prepare("SELECT detail FROM audit_log WHERE table_name='drawings' AND action='STATUS' AND row_id='ready-apr'").get();
    assert.deepEqual({ from: JSON.parse(statusAudit.detail).from, to: JSON.parse(statusAudit.detail).to }, { from: 'Reviewing', to: 'Approved' });

    const snapshot = () => JSON.stringify({
      drawings: f.db.prepare('SELECT id,status,current_round,review_deadline FROM drawings ORDER BY id').all(),
      tracker: f.db.prepare('SELECT drawing_id,reviewer_id,done,done_at FROM review_tracker ORDER BY drawing_id,reviewer_id').all(),
      history: f.db.prepare('SELECT COUNT(*) AS n FROM drawing_status_history').get(),
      audit: f.db.prepare('SELECT COUNT(*) AS n FROM audit_log').get(),
      updated: f.db.prepare('SELECT last_updated FROM projects WHERE id=?').get(P),
    });
    const committed = snapshot(), eventCount = events.length;
    // Same ID and same rows read the original result; nothing is written or published again.
    const replay = await f.post('/api/projects/' + P + '/send-all', { batchId, rows });
    assert.equal(replay.status, 200);
    assert.deepEqual(await replay.json(), body);
    assert.equal(snapshot(), committed);
    assert.equal(events.length, eventCount);
    // Conflicting reuse of the same ID is refused: changed flag, subset, reordered rows.
    for (const conflicting of [[{ ...rows[0], approved: false }, rows[1]], [rows[0]], [...rows].reverse()]) {
      const reused = await f.post('/api/projects/' + P + '/send-all', { batchId, rows: conflicting });
      assert.equal(reused.status, 409, await reused.clone().text());
      assert.equal(snapshot(), committed);
    }
    // The receipt is persisted: after a hub restart the same retry still only replays it.
    await f.restart();
    const afterRestart = await f.post('/api/projects/' + P + '/send-all', { batchId, rows });
    assert.equal(afterRestart.status, 200);
    assert.deepEqual(await afterRestart.json(), body);
    assert.equal(snapshot(), committed);
    // The client then packs with the same batch ID and drawing IDs, and can re-download the same archive.
    const pack = await f.post('/api/pcf/' + P + '/exports/batch', { drawingIds: ids, batchId });
    assert.equal(pack.status, 200, await pack.clone().text());
    const entries = unzip(Buffer.from(await pack.arrayBuffer()));
    assert.deepEqual([...entries.keys()].sort(), ['manifest.csv']);
    const archived = manifestRows(entries);
    assert.deepEqual(archived.map(row => row.drawingId), ids);
    assert.deepEqual(archived.map(row => [row.status, row.reason]), [['skipped', 'no PCF'], ['skipped', 'no PCF']]);
    assert.deepEqual((JSON.parse((f.db.prepare('SELECT manifest_json FROM pcf_export_batches WHERE project_id=? AND batch_id=?').get(P, batchId) as any).manifest_json)).map((row: any) => row.drawingId), ids);
    const redownload = await f.post('/api/pcf/' + P + '/exports/batch', { drawingIds: ids, batchId });
    assert.equal(redownload.status, 200);
    assert.deepEqual(manifestRows(unzip(Buffer.from(await redownload.arrayBuffer()))).map(row => row.exportId), archived.map(row => row.exportId));
    assert.equal(Number(f.db.prepare('SELECT COUNT(*) AS n FROM pcf_export_batches').get()!.n), 1);
    // The archive already belongs to these drawings; another selection cannot reuse the ID.
    assert.equal((await f.post('/api/pcf/' + P + '/exports/batch', { drawingIds: [...ids].reverse(), batchId })).status, 409);
  } finally { await f.cleanup(); }
});

test('Send All rejections are atomic: withdrawn checks, stale rev/round/APR, status, assignees, missing rows and validation', async () => {
  const f = await legacyFixture();
  try {
    await f.login();
    addReady(f.db, [
      { id: 'atom-a', assignees: ['engineer_b'] },
      { id: 'atom-b', assignees: ['engineer_a', 'engineer_b'], approved: true },
      { id: 'atom-empty', assignees: [] },
    ]);
    f.db.exec("INSERT INTO projects(id,name) VALUES('other','Other'); INSERT INTO drawings(id,project_id,status,current_round) VALUES('foreign','other','Reviewing','A');");
    const state = () => JSON.stringify({
      drawings: f.db.prepare('SELECT id,project_id,status,current_round,review_deadline FROM drawings ORDER BY id').all(),
      tracker: f.db.prepare('SELECT drawing_id,reviewer_id,done,done_at FROM review_tracker ORDER BY drawing_id,reviewer_id').all(),
      history: f.db.prepare('SELECT COUNT(*) AS n FROM drawing_status_history').get(),
      audit: f.db.prepare('SELECT COUNT(*) AS n FROM audit_log').get(),
      archives: f.db.prepare('SELECT COUNT(*) AS n FROM pcf_export_batches').get(),
    });
    const getJson = (url: string) => f.get(url).then(response => response.json());
    const send = async (batchId: string, rows: any[]) => {
      const response = await f.post('/api/projects/' + P + '/send-all', { batchId, rows });
      return { status: response.status, body: await response.json() as any };
    };
    const good = await sendAllRows(getJson, ['atom-a', 'atom-b']);
    const emptyRow = await sendAllRows(getJson, ['atom-empty']);
    const initial = state();
    // Invalid count/shape and unknown project never write.
    assert.equal((await send(randomUUID(), [])).status, 400);
    assert.equal((await send(randomUUID(), [...good, good[0]])).status, 400);
    assert.equal((await send('not-a-uuid', good)).status, 400);
    assert.equal((await send(randomUUID(), [{ ...good[0], approved: 'yes' }])).status, 400);
    assert.equal((await send(randomUUID(), [{ ...good[0], rev: '' }])).status, 400);
    assert.equal((await send(randomUUID(), [{ ...good[0], currentRound: '' }])).status, 400);
    assert.equal((await send(randomUUID(), [{ id: '../escape', rev: good[0].rev, currentRound: 'A', approved: false }])).status, 400);
    assert.equal((await f.post('/api/projects/missing-project/send-all', { batchId: randomUUID(), rows: good })).status, 404);
    assert.equal(state(), initial);

    // Retraction: a reviewer unchecks before the confirmed batch is submitted.
    f.db.prepare("UPDATE review_tracker SET done=0,done_at=NULL WHERE drawing_id='atom-b' AND reviewer_id='engineer_a'").run();
    const withdrawn = await send(randomUUID(), good);
    assert.equal(withdrawn.status, 409);
    assert.equal(withdrawn.body.code, 'SEND_ALL_CONFLICT');
    assert.deepEqual(withdrawn.body.conflicts.map((conflict: any) => conflict.id), ['atom-b']);
    assert.ok(withdrawn.body.conflicts[0].fields.includes('signoff'));
    assert.equal(withdrawn.body.conflicts[0].current.status, 'Reviewing');
    // Restore the check: failed attempts left no receipt or partial state, so the batch can be retried.
    f.db.prepare("UPDATE review_tracker SET done=1,done_at=? WHERE drawing_id='atom-b' AND reviewer_id='engineer_a'").run('2026-01-02T03:04:05.000Z');
    assert.equal(state(), initial);
    assert.equal(Number(f.db.prepare("SELECT COUNT(*) AS n FROM audit_log WHERE table_name='send_all'").get()!.n), 0);

    // Every other stale condition rejects the whole batch with the affected row(s) and no writes.
    const stale: Array<[string, any[], string, string]> = [
      ['stale rev', [{ ...good[0], rev: '0000000000000000' }, good[1]], 'atom-a', 'rev'],
      ['stale rev on second row', [good[0], { ...good[1], rev: '0000000000000000' }], 'atom-b', 'rev'],
      ['stale round', [{ ...good[0], currentRound: 'B' }, good[1]], 'atom-a', 'round'],
      ['APR added after confirmation', [{ ...good[0], approved: true }, good[1]], 'atom-a', 'apr'],
      ['APR removed after confirmation', [good[0], { ...good[1], approved: false }], 'atom-b', 'apr'],
      ['no assignees', emptyRow, 'atom-empty', 'assignees'],
      ['deleted/unknown drawing', [{ id: 'ghost-drawing', rev: '0000000000000000', currentRound: 'A', approved: false }], 'ghost-drawing', 'drawing'],
      ['drawing from another project', [{ id: 'foreign', rev: '0000000000000000', currentRound: 'A', approved: false }], 'foreign', 'drawing'],
    ];
    for (const [label, rows, id, field] of stale) {
      const result = await send(randomUUID(), rows);
      assert.equal(result.status, 409, label);
      assert.equal(result.body.code, 'SEND_ALL_CONFLICT', label);
      assert.deepEqual(result.body.conflicts.map((conflict: any) => conflict.id), [id], label);
      assert.ok(result.body.conflicts[0].fields.includes(field), label + ' -> ' + field + ' in ' + JSON.stringify(result.body.conflicts[0].fields));
      assert.equal(state(), initial, label + ' must not write anything');
    }
    // Non-Reviewing rows are rejected too (after a legitimate single-row commit).
    const commitB = await send(randomUUID(), [good[1]]);
    assert.equal(commitB.status, 200);
    const refreshedB = (await sendAllRows(getJson, ['atom-b']))[0];
    const notReviewing = await send(randomUUID(), [refreshedB]);
    assert.equal(notReviewing.status, 409);
    assert.deepEqual(notReviewing.body.conflicts.map((conflict: any) => conflict.id), ['atom-b']);
    assert.ok(notReviewing.body.conflicts[0].fields.includes('status'));
    // atom-a (valid in the earlier attempts) is still completely untouched.
    assert.equal(f.db.prepare("SELECT status FROM drawings WHERE id='atom-a'").get()!.status, 'Reviewing');
    assert.equal(Number(f.db.prepare("SELECT done FROM review_tracker WHERE drawing_id='atom-a' AND reviewer_id='engineer_b'").get()!.done), 1);
    assert.equal(f.db.prepare("SELECT done_at FROM review_tracker WHERE drawing_id='atom-a' AND reviewer_id='engineer_b'").get()!.done_at, '2026-01-02T03:04:05.000Z');
  } finally { await f.cleanup(); }
});

test('soft-deleted tracker rows do not block Send All, are not returned and are neither cleared nor revived', async () => {
  const f = await legacyFixture();
  try {
    await f.login();
    addReady(f.db, [{ id: 'del-1', assignees: ['engineer_b'] }]);
    f.db.prepare("INSERT INTO review_tracker(project_id,drawing_id,raw_drawing_ref,reviewer_id,done,done_at,_deleted) VALUES(?,?,?,?,?,?,1)").run(P, 'del-1', 'del-1', '__approved__', 1, '2026-01-01T00:00:00.000Z');
    f.db.prepare("INSERT INTO review_tracker(project_id,drawing_id,raw_drawing_ref,reviewer_id,done,done_at,_deleted) VALUES(?,?,?,?,?,?,1)").run(P, 'del-1', 'del-1', 'engineer_old', 1, '2026-01-01T00:00:00.000Z');
    const rows = await sendAllRows(url => f.get(url).then(response => response.json()), ['del-1']);
    assert.equal(rows[0].approved, false, 'a deleted APR row does not count as an approval');
    const response = await f.post('/api/projects/' + P + '/send-all', { batchId: randomUUID(), rows });
    assert.equal(response.status, 200, await response.clone().text());
    const body: any = await response.json();
    assert.equal(body.drawings[0].status, 'Waiting Reply');
    assert.deepEqual(body.reviewTracker['del-1'], { engineer_b: { done: 0, doneAt: null } });
    const active: any = f.db.prepare("SELECT done,done_at FROM review_tracker WHERE drawing_id='del-1' AND reviewer_id='engineer_b'").get();
    assert.deepEqual({ done: Number(active.done), doneAt: active.done_at }, { done: 0, doneAt: null });
    for (const reviewer of ['__approved__', 'engineer_old']) {
      const tombstone: any = f.db.prepare('SELECT done,done_at,_deleted FROM review_tracker WHERE drawing_id=? AND reviewer_id=?').get('del-1', reviewer);
      assert.deepEqual({ done: Number(tombstone.done), doneAt: tombstone.done_at, deleted: Number(tombstone._deleted) }, { done: 1, doneAt: '2026-01-01T00:00:00.000Z', deleted: 1 });
    }
  } finally { await f.cleanup(); }
});

test('two concurrent Send All batches for one drawing: at most one commits', async () => {
  const f = await legacyFixture();
  try {
    await f.login();
    addReady(f.db, [{ id: 'race-1' }]);
    const rows = await sendAllRows(url => f.get(url).then(response => response.json()), ['race-1']);
    const historyBefore = Number(f.db.prepare("SELECT COUNT(*) AS n FROM drawing_status_history WHERE drawing_id='race-1'").get()!.n);
    const ids = [randomUUID(), randomUUID()];
    const responses = await Promise.all(ids.map(async batchId => {
      const response = await f.post('/api/projects/' + P + '/send-all', { batchId, rows });
      return { batchId, status: response.status, body: await response.json() as any };
    }));
    assert.deepEqual(responses.map(result => result.status).sort(), [200, 409]);
    const winner = responses.find(result => result.status === 200)!;
    assert.equal(winner.body.drawings[0].status, 'Waiting Reply');
    assert.equal(f.db.prepare("SELECT status FROM drawings WHERE id='race-1'").get()!.status, 'Waiting Reply');
    assert.equal(Number(f.db.prepare("SELECT COUNT(*) AS n FROM drawing_status_history WHERE drawing_id='race-1'").get()!.n), historyBefore + 1, 'status advanced exactly once');
    assert.equal(Number(f.db.prepare("SELECT COUNT(*) AS n FROM review_tracker WHERE drawing_id='race-1' AND (done!=0 OR done_at IS NOT NULL)").get()!.n), 0);
    const receipts = f.db.prepare("SELECT row_id FROM audit_log WHERE table_name='send_all'").all() as any[];
    assert.deepEqual(receipts.map(row => row.row_id), [winner.batchId], 'only the winning batch owns a receipt');
  } finally { await f.cleanup(); }
});

test('Send All and new archives are capped at 100: 1/99/100 succeed, 101 is refused with zero writes; old archives still re-download', async () => {
  const f = await legacyFixture();
  try {
    await f.login();
    const ids = makeIds('cap-', 101);
    addReady(f.db, ids.map((id, index) => ({ id, approved: index === 0 })));
    f.hub.pcf.storage.create(P, ids[1], { clientId: 'fixture', clientName: 'fixture', ip: '' });
    const getJson = (url: string) => f.get(url).then(response => response.json());
    const send = async (batchId: string, rows: any[]) => {
      const response = await f.post('/api/projects/' + P + '/send-all', { batchId, rows });
      return { status: response.status, body: await response.json() as any };
    };
    const pack = (batchId: string, drawingIds: string[]) => f.post('/api/pcf/' + P + '/exports/batch', { drawingIds, batchId });
    const rows = await sendAllRows(getJson, ids);
    const captState = () => JSON.stringify({
      drawings: f.db.prepare("SELECT id,status,current_round FROM drawings WHERE id LIKE 'cap-%' ORDER BY id").all(),
      tracker: f.db.prepare("SELECT drawing_id,reviewer_id,done,done_at FROM review_tracker WHERE drawing_id LIKE 'cap-%' ORDER BY drawing_id,reviewer_id").all(),
      history: f.db.prepare('SELECT COUNT(*) AS n FROM drawing_status_history').get(),
      exports: f.db.prepare('SELECT COUNT(*) AS n FROM pcf_exports').get(),
      batches: f.db.prepare('SELECT COUNT(*) AS n FROM pcf_export_batches').get(),
    });
    const before101 = captState();
    // 101: invalid count -> 400, nothing written anywhere.
    assert.equal((await send(randomUUID(), rows)).status, 400);
    assert.equal(captState(), before101);
    assert.equal(Number(f.db.prepare("SELECT COUNT(*) AS n FROM audit_log WHERE table_name='send_all'").get()!.n), 0);
    // 100 with mixed APR and one PCF drawing: one Approved, one exported HTML, complete 100-row manifest.
    const batch100 = randomUUID(), first100 = rows.slice(0, 100);
    const committed = await send(batch100, first100);
    assert.equal(committed.status, 200, JSON.stringify(committed.body));
    assert.equal(committed.body.drawings.length, 100);
    assert.deepEqual(committed.body.drawings.map((drawing: any) => drawing.status).filter((status: string) => status === 'Approved'), ['Approved']);
    assert.equal(committed.body.drawings.find((drawing: any) => drawing.id === ids[0]).status, 'Approved');
    assert.equal(committed.body.drawings.find((drawing: any) => drawing.id === ids[1]).status, 'Waiting Reply');
    assert.equal(f.db.prepare("SELECT status FROM drawings WHERE id=?").get(ids[100])!.status, 'Reviewing', 'the 101st drawing was not touched');
    assert.equal(Number(f.db.prepare("SELECT done FROM review_tracker WHERE drawing_id=? AND reviewer_id='engineer_b'").get(ids[100])!.done), 1);
    const archived100 = await pack(batch100, first100.map(row => row.id));
    assert.equal(archived100.status, 200, await archived100.clone().text());
    const entries = unzip(Buffer.from(await archived100.arrayBuffer()));
    assert.equal([...entries.keys()].filter(name => name.endsWith('.html')).length, 1, 'only the PCF drawing is exported');
    const manifest = manifestRows(entries);
    assert.equal(manifest.length, 100);
    assert.equal(manifest.filter(row => row.status === 'exported').length, 1);
    assert.equal(manifest.find(row => row.status === 'exported')!.drawingId, ids[1]);
    assert.deepEqual([...new Set(manifest.filter(row => row.status === 'skipped').map(row => row.reason))], ['no PCF']);
    // A brand-new archive above the cap is refused and writes nothing.
    const archivesAfter100 = Number(f.db.prepare('SELECT COUNT(*) AS n FROM pcf_export_batches').get()!.n);
    assert.equal((await pack(randomUUID(), ids)).status, 400);
    assert.equal(Number(f.db.prepare('SELECT COUNT(*) AS n FROM pcf_export_batches').get()!.n), archivesAfter100);
    // 1 boundary: last drawing commits alone and packs.
    const batch1 = randomUUID(), only = rows.slice(100);
    assert.equal((await send(batch1, only)).status, 200);
    const archived1 = await pack(batch1, [ids[100]]);
    assert.equal(archived1.status, 200);
    const manifest1 = manifestRows(unzip(Buffer.from(await archived1.arrayBuffer())));
    assert.deepEqual(manifest1.map(row => [row.drawingId, row.status, row.reason]), [[ids[100], 'skipped', 'no PCF']]);
    // 99 boundary.
    const ids99 = makeIds('ninety-', 99);
    addReady(f.db, ids99.map((id, index) => ({ id, approved: index === 0 })));
    const rows99 = await sendAllRows(getJson, ids99), batch99 = randomUUID();
    const committed99 = await send(batch99, rows99);
    assert.equal(committed99.status, 200, JSON.stringify(committed99.body));
    assert.deepEqual([...new Set(committed99.body.drawings.map((drawing: any) => drawing.status))].sort(), ['Approved', 'Waiting Reply']);
    const archived99 = await pack(batch99, ids99);
    assert.equal(archived99.status, 200);
    assert.equal(manifestRows(unzip(Buffer.from(await archived99.arrayBuffer()))).length, 99);
    // A pre-limit (>100) archive still re-downloads its original manifest, unchanged.
    const oldIds = makeIds('oldbig-', 150);
    addReady(f.db, oldIds.map(id => ({ id })));
    const legacyBatch = randomUUID();
    const legacyManifest = oldIds.map(id => ({ drawingId: id, drawingNo: id, title: id, round: 'A', approval: '', total: '', open: '', baseRev: '', exportId: '', file: '', status: 'skipped', reason: 'no PCF' }));
    f.db.prepare('INSERT INTO pcf_export_batches(project_id,batch_id,request_hash,filename,manifest_json) VALUES(?,?,?,?,?)').run(P, legacyBatch, sendAllArchiveHash(oldIds), 'Legacy_SendAll_20260101-0000.zip', JSON.stringify(legacyManifest));
    const archivesBeforeLegacy = Number(f.db.prepare('SELECT COUNT(*) AS n FROM pcf_export_batches').get()!.n);
    const legacyDownload = await pack(legacyBatch, oldIds);
    assert.equal(legacyDownload.status, 200, await legacyDownload.clone().text());
    const legacyRows = manifestRows(unzip(Buffer.from(await legacyDownload.arrayBuffer())));
    assert.equal(legacyRows.length, 150);
    assert.deepEqual(legacyRows.map(row => row.drawingId), oldIds);
    assert.equal(Number(f.db.prepare('SELECT COUNT(*) AS n FROM pcf_export_batches').get()!.n), archivesBeforeLegacy, 're-download adds no history row');
    assert.equal((await pack(legacyBatch, [...oldIds].reverse())).status, 409, 're-download must use the original list order');
    assert.equal((await pack(randomUUID(), oldIds)).status, 400, 'a new archive above 100 is still refused');

    // An archive that predates the receipt protocol cannot be claimed by a new Send All, even with the same list.
    addReady(f.db, [{ id: 'claim-a' }, { id: 'claim-b' }]);
    const claimIds = ['claim-a', 'claim-b'], claimBatch = randomUUID();
    const claimRows = await sendAllRows(getJson, claimIds);
    const claimManifest = claimIds.map(id => ({ drawingId: id, drawingNo: id, title: id, round: 'A', approval: '', total: '', open: '', baseRev: '', exportId: '', file: '', status: 'skipped', reason: 'no PCF' }));
    f.db.prepare('INSERT INTO pcf_export_batches(project_id,batch_id,request_hash,filename,manifest_json) VALUES(?,?,?,?,?)').run(P, claimBatch, sendAllArchiveHash(claimIds), 'Old_SendAll_20260101-0001.zip', JSON.stringify(claimManifest));
    const claimed = await send(claimBatch, claimRows);
    assert.equal(claimed.status, 409, 'a legacy archive without receipt is not adopted by Send All');
    assert.equal(f.db.prepare("SELECT status FROM drawings WHERE id='claim-a'").get()!.status, 'Reviewing');
    assert.equal(Number(f.db.prepare("SELECT done FROM review_tracker WHERE drawing_id='claim-a' AND reviewer_id='engineer_b'").get()!.done), 1);
    assert.equal(Number(f.db.prepare("SELECT COUNT(*) AS n FROM audit_log WHERE table_name='send_all' AND row_id=?").get(claimBatch)!.n), 0);
    const claimDownload = await pack(claimBatch, claimIds);
    assert.equal(claimDownload.status, 200, 'the legacy archive itself stays readable through the export endpoint');
    assert.deepEqual(manifestRows(unzip(Buffer.from(await claimDownload.arrayBuffer()))).map(row => row.drawingId), claimIds);

    // A committed-but-not-yet-packed receipt owns its batch ID: the archive must use exactly the committed rows in order.
    addReady(f.db, [{ id: 'mix-a' }, { id: 'mix-b' }]);
    const mixIds = ['mix-a', 'mix-b'], mixBatch = randomUUID();
    const mixRows = await sendAllRows(getJson, mixIds);
    assert.equal((await send(mixBatch, mixRows)).status, 200);
    for (const wrong of [['mix-a'], ['mix-b', 'mix-a'], ['mix-a', 'claim-b']]) {
      const refused = await pack(mixBatch, wrong);
      assert.equal(refused.status, 409, 'archive selection must match the committed rows: ' + wrong.join(','));
    }
    assert.equal(Number(f.db.prepare("SELECT COUNT(*) AS n FROM pcf_export_batches WHERE batch_id=?").get(mixBatch)!.n), 0);
    const mixArchive = await pack(mixBatch, mixIds);
    assert.equal(mixArchive.status, 200);
    assert.deepEqual(manifestRows(unzip(Buffer.from(await mixArchive.arrayBuffer()))).map(row => row.drawingId), mixIds);
    // Replaying the receipt still works after packing and keeps returning the committed result.
    const mixReplay = await f.post('/api/projects/' + P + '/send-all', { batchId: mixBatch, rows: mixRows });
    assert.equal(mixReplay.status, 200);
    assert.equal((await mixReplay.json()).drawings.length, 2);
  } finally { await f.cleanup(); }
});

test('legacy project PATCH: Send All shaped saves over 100 are refused whole; bulk status, tracker-only saves, <=100 Send All and ordinary saves keep working', async () => {
  const f = await legacyFixture();
  try {
    await f.login();
    const oldIds = makeIds('la-', 101), trackerOnlyIds = makeIds('lt-', 101), hundredIds = makeIds('lh-', 100), fullIds = makeIds('lf-', 100), statusOnlyIds = makeIds('ls-', 101);
    addReady(f.db, [...oldIds, ...trackerOnlyIds, ...hundredIds, ...fullIds, ...statusOnlyIds].map(id => ({ id })));
    const sendAllPatch = (ids: string[]) => ({
      updatedDrawings: ids.map(id => ({ id, changes: { status: 'Waiting Reply', reviewDeadline: null } })),
      reviewTracker: Object.fromEntries(ids.map(id => [id, { engineer_b: { done: false }, __approved__: { done: false } }])),
    });
    const stateOf = (like: string) => JSON.stringify({
      drawings: f.db.prepare('SELECT id,status,current_round,review_deadline FROM drawings WHERE id LIKE ? ORDER BY id').all(like),
      tracker: f.db.prepare('SELECT drawing_id,reviewer_id,done,done_at FROM review_tracker WHERE drawing_id LIKE ? ORDER BY drawing_id,reviewer_id').all(like),
      history: f.db.prepare('SELECT COUNT(*) AS n FROM drawing_status_history WHERE drawing_id LIKE ?').get(like),
    });
    // Old page Send All with 101 ready drawings -> 400 before any write.
    const before = stateOf('la-%');
    const rejected = await f.patch('/api/projects/' + P, sendAllPatch(oldIds));
    assert.equal(rejected.status, 400);
    assert.match((await rejected.json()).error, /100/);
    assert.equal(stateOf('la-%'), before);
    assert.equal(Number(f.db.prepare("SELECT COUNT(*) AS n FROM audit_log WHERE table_name='drawings' AND action='STATUS' AND row_id LIKE 'la-%'").get()!.n), 0);
    // Ordinary bulk status PATCH of 101 drawings (no check clearing) keeps its original semantics.
    const bulk = await f.patch('/api/projects/' + P, { updatedDrawings: oldIds.map(id => ({ id, changes: { status: 'Waiting Reply' } })) });
    assert.equal(bulk.status, 200, await bulk.clone().text());
    assert.equal(Number(f.db.prepare("SELECT COUNT(*) AS n FROM drawings WHERE id LIKE 'la-%' AND status='Waiting Reply'").get()!.n), 101);
    assert.equal(Number(f.db.prepare("SELECT COUNT(*) AS n FROM review_tracker WHERE drawing_id LIKE 'la-%' AND done=1 AND done_at IS NOT NULL").get()!.n), 101, 'bulk status leaves checks alone');
    // Ordinary tracker-only save clearing 101 rows (no status change) keeps its original semantics too.
    const trackerOnly = await f.patch('/api/projects/' + P, { reviewTracker: Object.fromEntries(trackerOnlyIds.map(id => [id, { engineer_b: { done: false }, __approved__: { done: false } }])) });
    assert.equal(trackerOnly.status, 200, await trackerOnly.clone().text());
    assert.equal(Number(f.db.prepare("SELECT COUNT(*) AS n FROM drawings WHERE id LIKE 'lt-%' AND status='Reviewing'").get()!.n), 101);
    assert.equal(Number(f.db.prepare("SELECT COUNT(*) AS n FROM review_tracker WHERE drawing_id LIKE 'lt-%' AND done!=0").get()!.n), 0);
    // The same Send All shape at exactly 100 is still accepted for old pages (mixed Waiting Reply/Approved).
    const half = hundredIds.slice(0, 50), rest = hundredIds.slice(50);
    const allowed = await f.patch('/api/projects/' + P, {
      updatedDrawings: [...half.map(id => ({ id, changes: { status: 'Waiting Reply', reviewDeadline: null } })), ...rest.map(id => ({ id, changes: { status: 'Approved', reviewDeadline: null } }))],
      reviewTracker: sendAllPatch(hundredIds).reviewTracker,
    });
    assert.equal(allowed.status, 200, await allowed.clone().text());
    assert.equal(Number(f.db.prepare("SELECT COUNT(*) AS n FROM drawings WHERE id LIKE 'lh-%' AND status='Waiting Reply'").get()!.n), 50);
    assert.equal(Number(f.db.prepare("SELECT COUNT(*) AS n FROM drawings WHERE id LIKE 'lh-%' AND status='Approved'").get()!.n), 50);
    assert.equal(Number(f.db.prepare("SELECT COUNT(*) AS n FROM review_tracker WHERE drawing_id LIKE 'lh-%' AND (done!=0 OR done_at IS NOT NULL)").get()!.n), 0);
    // Older pages may send whole drawing rows instead of {changes}; the same guard still recognises them.
    const fullRows = (await (await f.get('/api/projects/' + P + '/drawings?ids=' + fullIds.join(','))).json()).drawings.map((drawing: any) => ({ ...drawing, status: 'Waiting Reply' }));
    const fullAllowed = await f.patch('/api/projects/' + P, { updatedDrawings: fullRows, reviewTracker: sendAllPatch(fullIds).reviewTracker });
    assert.equal(fullAllowed.status, 200, await fullAllowed.clone().text());
    assert.equal(Number(f.db.prepare("SELECT COUNT(*) AS n FROM drawings WHERE id LIKE 'lf-%' AND status='Waiting Reply'").get()!.n), 100);
    // A 101-row status PATCH without matching cleared checks is ordinary bulk status, not Send All.
    const statusOnly = await f.patch('/api/projects/' + P, { updatedDrawings: statusOnlyIds.map(id => ({ id, changes: { status: 'Waiting Reply' } })) });
    assert.equal(statusOnly.status, 200, await statusOnly.clone().text());
    assert.equal(Number(f.db.prepare("SELECT COUNT(*) AS n FROM drawings WHERE id LIKE 'ls-%' AND status='Waiting Reply'").get()!.n), 101);
  } finally { await f.cleanup(); }
});
test('kjx Send All: manager with project membership only, operator-bound receipts, ordered request identity and legacy PATCH guard', async () => {
  const f = await kjxFixture();
  try {
    addReady(f.db, [{ id: 'kjx-1' }, { id: 'kjx-2' }, { id: 'kjx-3' }]);
    f.db.exec("INSERT INTO project_team_reviewers VALUES('proj-test-001','manager1'),('proj-test-001','manager2')");
    const ids = ['kjx-1', 'kjx-2', 'kjx-3'];
    const rows = await sendAllRows(url => f.request(url, { sub: 'manager1', role: 'manager' }).then(response => response.json()), ids);
    const send = async (sub: string, role: string, batchId: string, bodyRows: any[]) => {
      const response = await f.request('/api/projects/' + P + '/send-all', { sub, role, method: 'POST', body: { batchId, rows: bodyRows } });
      return { status: response.status, body: await response.json() as any };
    };
    // Capability first (reviewer/viewer lack drawing.update), then project membership for managers.
    for (const role of ['reviewer', 'viewer']) {
      const denied = await send('manager1', role, randomUUID(), [rows[0]]);
      assert.equal(denied.status, 403, role);
      assert.equal(denied.body.capability, 'drawing.update');
    }
    const outsider = await send('outsider', 'manager', randomUUID(), [rows[0]]);
    assert.equal(outsider.status, 403);
    assert.equal(outsider.body.capability, 'project.member');
    // Manager with membership commits and the receipt stores the KJX operator.
    const batchId = randomUUID(), single = [rows[0]];
    const committed = await send('manager1', 'manager', batchId, single);
    assert.equal(committed.status, 200, JSON.stringify(committed.body));
    assert.equal(committed.body.drawings[0].status, 'Waiting Reply');
    const receipt: any = f.db.prepare("SELECT actor_id,actor_name FROM audit_log WHERE table_name='send_all' AND row_id=?").get(batchId);
    assert.equal(receipt.actor_id, 'manager1');
    assert.equal(receipt.actor_name, 'Test manager1');
    const history = () => Number(f.db.prepare('SELECT COUNT(*) AS n FROM drawing_status_history').get()!.n);
    const afterCommit = history();
    // Same operator + same rows replays without writing again.
    const replay = await send('manager1', 'manager', batchId, single);
    assert.equal(replay.status, 200);
    assert.deepEqual(replay.body, committed.body);
    assert.equal(history(), afterCommit);
    // Another operator (even a project manager) cannot read or claim this receipt.
    const stolen = await send('manager2', 'manager', batchId, single);
    assert.equal(stolen.status, 403);
    assert.match(stolen.body.error, /another editor/);
    assert.equal(history(), afterCommit);
    // Same operator with a changed request is a conflict.
    assert.equal((await send('manager1', 'manager', batchId, [{ ...rows[0], approved: true }])).status, 409);
    assert.equal(history(), afterCommit);
    // Admin does not need membership; its batch identity is order-sensitive (reordered retry is refused).
    const adminBatch = randomUUID(), adminRows = rows.slice(1);
    const adminCommit = await send('platform-admin', 'admin', adminBatch, adminRows);
    assert.equal(adminCommit.status, 200, JSON.stringify(adminCommit.body));
    assert.deepEqual(adminCommit.body.drawings.map((drawing: any) => drawing.id), ['kjx-2', 'kjx-3']);
    const adminHistory = history();
    assert.equal((await send('platform-admin', 'admin', adminBatch, [...adminRows].reverse())).status, 409);
    assert.equal(history(), adminHistory);
    // The KJX project PATCH keeps the same legacy Send All guard (>100 is refused before any write).
    const oldIds = makeIds('kjxold-', 101);
    addReady(f.db, oldIds.map(id => ({ id })));
    const patchBody = {
      updatedDrawings: oldIds.map(id => ({ id, changes: { status: 'Waiting Reply', reviewDeadline: null } })),
      reviewTracker: Object.fromEntries(oldIds.map(id => [id, { engineer_b: { done: false }, __approved__: { done: false } }])),
    };
    const rejected = await f.request('/api/projects/' + P, { sub: 'manager1', role: 'manager', method: 'PATCH', body: patchBody });
    assert.equal(rejected.status, 400);
    assert.equal(Number(f.db.prepare("SELECT COUNT(*) AS n FROM drawings WHERE id LIKE 'kjxold-%' AND status='Reviewing'").get()!.n), 101);
    assert.equal(Number(f.db.prepare("SELECT COUNT(*) AS n FROM review_tracker WHERE drawing_id LIKE 'kjxold-%' AND done=1").get()!.n), 101);
  } finally { await f.cleanup(); }
});
test('Send All discard: closes an uncommitted batch for good and returns the receipt of a committed one', async () => {
  const f = await legacyFixture('send-all-admin');
  try {
    await f.login();
    addReady(f.db, [{ id: 'disc-a' }, { id: 'disc-b' }]);
    const getJson = (url: string) => f.get(url).then(response => response.json());
    // Uncommitted: the discard marker makes a delayed POST with the same ID a 409 that writes nothing.
    const closedId = randomUUID();
    const rowsA = await sendAllRows(getJson, ['disc-a']);
    const discarded = await f.post('/api/projects/' + P + '/send-all/' + closedId + '/discard', {});
    assert.equal(discarded.status, 200, await discarded.clone().text());
    assert.deepEqual(await discarded.json(), { discarded: true });
    const again = await f.post('/api/projects/' + P + '/send-all/' + closedId + '/discard', {});
    assert.deepEqual(await again.json(), { discarded: true }, 'discard is idempotent');
    const late = await f.post('/api/projects/' + P + '/send-all', { batchId: closedId, rows: rowsA });
    assert.equal(late.status, 409);
    assert.equal((await late.json()).code, 'SEND_ALL_DISCARDED');
    assert.equal(f.db.prepare("SELECT status FROM drawings WHERE id='disc-a'").get()!.status, 'Reviewing');
    assert.equal(Number(f.db.prepare("SELECT COUNT(*) AS n FROM review_tracker WHERE drawing_id='disc-a' AND done=1").get()!.n), 1);
    // Committed (response lost on the client): discard returns the original receipt and changes nothing.
    const sentId = randomUUID();
    const rowsB = await sendAllRows(getJson, ['disc-b']);
    const sent = await f.post('/api/projects/' + P + '/send-all', { batchId: sentId, rows: rowsB });
    assert.equal(sent.status, 200, await sent.clone().text());
    const receipt = await sent.json();
    const auditBefore = Number(f.db.prepare('SELECT COUNT(*) AS n FROM audit_log').get()!.n);
    const lost = await f.post('/api/projects/' + P + '/send-all/' + sentId + '/discard', {});
    assert.equal(lost.status, 200);
    assert.deepEqual(await lost.json(), { discarded: false, committed: receipt });
    assert.equal(Number(f.db.prepare('SELECT COUNT(*) AS n FROM audit_log').get()!.n), auditBefore, 'no discard marker for a committed batch');
    const replay = await f.post('/api/projects/' + P + '/send-all', { batchId: sentId, rows: rowsB });
    assert.deepEqual(await replay.json(), receipt, 'the committed batch still replays');
    const invalid = await f.post('/api/projects/' + P + '/send-all/not-a-uuid/discard', {});
    assert.equal(invalid.status, 400);
    // Receipt lookups by batch ID use an index instead of scanning the project audit log.
    const plan = f.db.prepare("EXPLAIN QUERY PLAN SELECT actor_id,detail FROM audit_log WHERE project_id=? AND table_name=? AND row_id=? AND action=? ORDER BY id DESC LIMIT 1").all(P, 'send_all', sentId, 'COMMIT') as any[];
    assert.ok(plan.some(row => /USING INDEX audit_log_row/.test(String(row.detail))), JSON.stringify(plan));
  } finally { await f.cleanup(); }
});

test('project PATCH binds reviewTracker rows to trackerRounds and rejects a stale round without writing anything', async () => {
  const f = await legacyFixture('send-all-admin');
  try {
    await f.login();
    addReady(f.db, [{ id: 'round-x', done: false, round: 'B' }]);
    const stale = await f.patch('/api/projects/' + P, {
      projectName: String(f.db.prepare('SELECT name FROM projects WHERE id=?').get(P)!.name),
      reviewTracker: { 'round-x': { engineer_b: { done: true, doneAt: '2026-01-01T00:00:00.000Z' } } },
      trackerRounds: { 'round-x': 'A' },
    });
    assert.equal(stale.status, 409, await stale.clone().text());
    const body = await stale.json();
    assert.equal(body.code, 'TRACKER_ROUND_STALE');
    assert.deepEqual(body.drawingIds, ['round-x']);
    assert.equal(Number(f.db.prepare("SELECT done FROM review_tracker WHERE drawing_id='round-x' AND reviewer_id='engineer_b'").get()!.done), 0);
    const current = await f.patch('/api/projects/' + P, {
      projectName: String(f.db.prepare('SELECT name FROM projects WHERE id=?').get(P)!.name),
      reviewTracker: { 'round-x': { engineer_b: { done: true, doneAt: '2026-01-01T00:00:00.000Z' } } },
      trackerRounds: { 'round-x': 'B' },
    });
    assert.equal(current.status, 200, await current.clone().text());
    assert.equal(Number(f.db.prepare("SELECT done FROM review_tracker WHERE drawing_id='round-x' AND reviewer_id='engineer_b'").get()!.done), 1);
    const malformed = await f.patch('/api/projects/' + P, { reviewTracker: {}, trackerRounds: ['B'] });
    assert.equal(malformed.status, 400);
  } finally { await f.cleanup(); }
});
