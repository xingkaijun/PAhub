import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { createHub } from '../src/app.ts';
import { ROOT_DIR } from '../src/config.ts';

const KEYS = ['PORT', 'PAHUB_DATA_DIR', 'PAPC_DB_PATH', 'PAPC_DIST_DIR', 'API_TOKEN', 'ADMIN_PASSWORD', 'PAHUB_BASIC_AUTH', 'AUTH_MODE', 'PCF_GRANT_SECRET'];

async function fixture() {
  const dir = await mkdtemp(path.join(tmpdir(), 'pahub-snapshot-restore-'));
  const old = Object.fromEntries(KEYS.map(key => [key, process.env[key]]));
  const password = 'snapshot-restore-password';
  Object.assign(process.env, {
    PORT: '0', AUTH_MODE: 'legacy', PAHUB_DATA_DIR: dir, PAPC_DB_PATH: path.join(dir, 'papc.db'),
    PAPC_DIST_DIR: path.join(process.cwd(), 'dist'), API_TOKEN: '', ADMIN_PASSWORD: password, PAHUB_BASIC_AUTH: '',
  });
  delete process.env.PCF_GRANT_SECRET;
  const hub = await createHub({ host: '127.0.0.1' });
  hub.db.exec(await readFile(path.join(ROOT_DIR, 'hub-server/test/fixtures/seed-test-data.sql'), 'utf8'));
  const origin = 'http://127.0.0.1:' + hub.port;
  let cookie = '';
  const raw = async (url: string, method = 'GET', body?: unknown) => {
    const response = await fetch(origin + url, {
      method,
      headers: { 'Content-Type': 'application/json', Origin: origin, ...(cookie ? { Cookie: cookie } : {}) },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    if (response.headers.has('set-cookie')) cookie = response.headers.get('set-cookie')!.split(';')[0];
    return response;
  };
  const call = async (url: string, method = 'GET', body?: unknown) => {
    const response = await raw(url, method, body);
    const text = await response.text();
    const data = text ? JSON.parse(text) : null;
    if (!response.ok) throw Object.assign(new Error('HTTP ' + response.status + ' ' + text), { status: response.status, data });
    return data;
  };
  await call('/api/session', 'POST', { password });
  const cleanup = async () => {
    await hub.close();
    for (const [key, previous] of Object.entries(old)) previous === undefined ? delete process.env[key] : process.env[key] = previous;
    await rm(dir, { recursive: true, force: true });
  };
  return { hub, raw, call, cleanup };
}

const four = (drawing: any) => ({
  status: drawing.status,
  currentRound: drawing.currentRound,
  reviewDeadline: drawing.reviewDeadline,
  statusHistory: drawing.statusHistory,
});

test('import preview lists drawings changed or added since the export and writes nothing', async () => {
  const f = await fixture();
  try {
    const P = 'proj-test-001';
    const drawings = async () => (await f.call(`/api/projects/${P}`, 'POST', {})).drawings as any[];
    const snapshot = await f.call('/api/admin/api/export');
    assert.deepEqual((await f.call('/api/admin/api/import/preview', 'POST', snapshot)).changes, []);
    const target = (await drawings()).find(d => d.id === 'dwg-002');
    await f.call(`/api/projects/${P}`, 'PATCH', { updatedDrawings: [{ id: target.id, title: 'edited after export', rev: target.rev }, { id: 'dwg-after-export', title: 'added later' }] });
    const preview = await f.call('/api/admin/api/import/preview', 'POST', snapshot);
    assert.deepEqual(preview.changes.map((c: any) => [c.id, c.action]).sort(), [['dwg-002', 'overwrite'], ['dwg-after-export', 'delete']]);
    assert.equal((await drawings()).find(d => d.id === 'dwg-002').title, 'edited after export');
  } finally { await f.cleanup(); }
});

test('admin export overwrite restores non-PCF status/round/deadline/history exactly and repeat import is idempotent', async () => {
  const f = await fixture();
  try {
    const P = 'proj-test-001', D = 'dwg-002';
    const detail = async () => ((await f.call(`/api/projects/${P}`, 'POST', {})).drawings as any[]).find(d => d.id === D);
    const original = four(await detail());
    const snapshot = await f.call('/api/admin/api/export');
    const bulk = async (status: string) => f.call(`/api/projects/${P}/bulk-status`, 'POST', {
      status, batchId: randomUUID(), rows: [{ id: D, rev: (await detail()).rev }],
    });
    await bulk('Waiting Reply');
    await bulk('Reviewing');
    await bulk('Waiting Reply');
    const mutated = four(await detail());
    assert.equal(mutated.status, 'Waiting Reply');
    assert.equal(mutated.currentRound, 'B');
    assert.ok(mutated.statusHistory.length > original.statusHistory.length);

    const imported = await f.call('/api/admin/api/import', 'POST', snapshot);
    assert.equal(imported.success, true);
    assert.equal(imported.imported, 1);
    assert.equal(imported.conflicts, undefined);
    const restored = four(await detail());
    assert.equal(restored.status, original.status);
    assert.equal(restored.currentRound, original.currentRound);
    assert.equal(restored.reviewDeadline, original.reviewDeadline);
    assert.deepEqual(restored.statusHistory, original.statusHistory);
    assert.equal(restored.statusHistory.some((h: any) => String(h.content).includes('B -> C')), false);
    const historyCount = () => Number(f.hub.db.prepare('SELECT COUNT(*) AS n FROM drawing_status_history WHERE drawing_id=?').get(D)!.n);
    const countAfterFirst = historyCount();
    assert.equal(countAfterFirst, original.statusHistory.length);

    const again = await f.call('/api/admin/api/import', 'POST', structuredClone(snapshot));
    assert.equal(again.success, true);
    assert.deepEqual(four(await detail()), original);
    assert.equal(historyCount(), countAfterFirst);

    // Ordinary app edits still run the business transition and advance A -> B.
    await f.call(`/api/projects/${P}`, 'PATCH', { updatedDrawings: [{ id: D, status: 'Waiting Reply' }] });
    await f.call(`/api/projects/${P}`, 'PATCH', { updatedDrawings: [{ id: D, status: 'Reviewing' }] });
    const daily = four(await detail());
    assert.equal(daily.status, 'Reviewing');
    assert.equal(daily.currentRound, 'B');
    assert.ok(daily.statusHistory.some((h: any) => String(h.content).includes('Round: A -> B')));
    assert.ok(daily.statusHistory.length > original.statusHistory.length);
  } finally { await f.cleanup(); }
});

test('new non-PCF snapshot keeps exact workflow fields, history and tracker/APR without synthetic transitions', async () => {
  const f = await fixture();
  try {
    const exported = await f.call('/api/admin/api/export');
    const template = exported.projects[0].project.drawings.find((d: any) => d.id === 'dwg-002');
    const drawing = {
      ...template, id: 'dwg-snap-new', customId: 'SNAP-001', drawingNo: 'SNAP-001', title: 'Snapshot drawing',
      discipline: 'Piping', assignees: ['engineer_b', 'senior_eng_c'], status: 'Reviewing', version: 'C', currentRound: 'C',
      reviewDeadline: '2026-12-29T04:44:09.000Z', manualCommentsCount: 7, manualOpenCommentsCount: 3,
      checked: 1, checkedSynced: 0, receivedDate: '2026-04-05', category: 'B', deadline: '2026-05-01', logs: [],
      remarks: [{ id: 'snap-remark-1', content: 'keep me', createdAt: '2026-04-06T00:00:00.000Z', resolved: 1 }],
      statusHistory: [
        { id: 'snap-hist-1', content: 'Status: Pending -> Reviewing', createdAt: '2026-04-01T00:00:00.000Z' },
        { id: 'snap-hist-2', content: 'Status: Waiting Reply -> Reviewing | Round: A -> C', createdAt: '2026-04-02T00:00:00.000Z' },
      ],
      hasPcf: false, rev: 'stale-rev',
    };
    const tracker = {
      'dwg-snap-new': {
        engineer_b: { done: 1, doneAt: '2026-04-03T00:00:00.000Z' },
        senior_eng_c: { done: 0, doneAt: null },
        __approved__: { done: 1, doneAt: '2026-04-03T00:00:00.000Z' },
      },
    };
    const payload = {
      projects: [{ project: { ...structuredClone(exported.projects[0].project), id: 'proj-snapshot-new', name: 'Snapshot project', drawings: [drawing] }, reviewTracker: tracker }],
    };
    const imported = await f.call('/api/admin/api/import', 'POST', payload);
    assert.equal(imported.success, true);
    assert.equal(imported.imported, 1);
    const read = async () => ((await f.call('/api/projects/proj-snapshot-new', 'POST', {})).drawings as any[]).find(d => d.id === 'dwg-snap-new');
    let got = await read();
    assert.deepEqual(four(got), four(drawing));
    assert.equal(got.version, 'C');
    assert.equal(got.manualCommentsCount, 7);
    assert.equal(got.manualOpenCommentsCount, 3);
    assert.equal(got.title, 'Snapshot drawing');
    assert.deepEqual([...got.assignees].sort(), ['engineer_b', 'senior_eng_c']);
    assert.equal(got.remarks[0].content, 'keep me');
    assert.equal(got.remarks[0].resolved, 1);
    const trackerAfter = await f.call('/api/projects/proj-snapshot-new/review-tracker');
    assert.equal(trackerAfter['dwg-snap-new'].engineer_b.done, 1);
    assert.equal(trackerAfter['dwg-snap-new'].engineer_b.doneAt, '2026-04-03T00:00:00.000Z');
    assert.equal(trackerAfter['dwg-snap-new'].__approved__.done, 1);

    const again = await f.call('/api/admin/api/import', 'POST', structuredClone(payload));
    assert.equal(again.success, true);
    got = await read();
    assert.deepEqual(four(got), four(drawing));
    assert.deepEqual(await f.call('/api/projects/proj-snapshot-new/review-tracker'), trackerAfter);
    assert.equal(Number(f.hub.db.prepare('SELECT COUNT(*) AS n FROM drawing_status_history WHERE drawing_id=?').get('dwg-snap-new')!.n), 2);
  } finally { await f.cleanup(); }
});

test('old snapshots without workflow fields preserve existing values and use defaults for new rows', async () => {
  const f = await fixture();
  try {
    const projectId = 'proj-legacy-snap', drawingId = 'dwg-legacy';
    const history = [
      { id: 'legacy-hist-1', content: 'Status: Pending -> Reviewing', createdAt: '2026-01-01T00:00:00.000Z' },
      { id: 'legacy-hist-2', content: 'Comments: 0/0 -> 2/1', createdAt: '2026-01-02T00:00:00.000Z' },
    ];
    const full = {
      projects: [{
        project: {
          id: projectId, name: 'Legacy snapshot', drawings: [{
            id: drawingId, customId: 'LEG-1', drawingNo: 'LEG-1', title: 'Complete row', discipline: 'Piping',
            assignees: ['engineer_b'], status: 'Reviewing', version: 'B', currentRound: 'B',
            reviewDeadline: '2026-12-29T04:44:09.000Z', manualCommentsCount: 2, manualOpenCommentsCount: 1,
            checked: 0, checkedSynced: 0, receivedDate: '2026-04-01', category: 'B', deadline: '2026-05-01', logs: [],
            remarks: [{ id: 'legacy-remark', content: 'keep', createdAt: '2026-01-03T00:00:00.000Z', resolved: 0 }],
            statusHistory: history, hasPcf: false,
          }],
        },
        reviewTracker: { [drawingId]: { engineer_b: { done: 1, doneAt: '2026-01-04T00:00:00.000Z' } } },
      }],
    };
    await f.call('/api/admin/api/import', 'POST', full);
    const before = ((await f.call(`/api/projects/${projectId}`, 'POST', {})).drawings as any[])[0] as any;

    const minimal = { projects: [{ project: { id: projectId, name: 'Legacy snapshot renamed', drawings: [{ id: drawingId, title: 'Title from old backup' }] } }] };
    const imported = await f.call('/api/admin/api/import', 'POST', minimal);
    assert.equal(imported.success, true);
    const after = ((await f.call(`/api/projects/${projectId}`, 'POST', {})).drawings as any[])[0] as any;
    assert.equal(after.title, 'Title from old backup');
    assert.equal(after.status, 'Reviewing');
    assert.equal(after.currentRound, 'B');
    assert.equal(after.reviewDeadline, '2026-12-29T04:44:09.000Z');
    assert.deepEqual(after.statusHistory, before.statusHistory);
    assert.deepEqual(after.assignees, before.assignees);
    assert.equal(after.remarks.length, 1);
    assert.equal(after.manualCommentsCount, 2);

    const fresh = { projects: [{ project: { id: 'proj-legacy-new', name: 'Bare project', drawings: [{ id: 'dwg-bare', title: 'Bare row' }] } }] };
    await f.call('/api/admin/api/import', 'POST', fresh);
    const bare = ((await f.call('/api/projects/proj-legacy-new', 'POST', {})).drawings as any[])[0] as any;
    assert.equal(bare.title, 'Bare row');
    assert.equal(bare.status, 'Pending');
    assert.equal(bare.currentRound, 'A');
    assert.equal(bare.reviewDeadline, null);
    assert.deepEqual(bare.statusHistory, []);
  } finally { await f.cleanup(); }
});

test('admin import rolls back the whole batch on invalid rows and on verification mismatch', async () => {
  const f = await fixture();
  try {
    const P = 'proj-test-001', D = 'dwg-002';
    const detail = async () => ((await f.call(`/api/projects/${P}`, 'POST', {})).drawings as any[]).find(d => d.id === D);
    const snapshot = await f.call('/api/admin/api/export');
    const bulk = async (status: string) => f.call(`/api/projects/${P}/bulk-status`, 'POST', {
      status, batchId: randomUUID(), rows: [{ id: D, rev: (await detail()).rev }],
    });
    await bulk('Waiting Reply');
    await bulk('Reviewing');
    const state = async () => ({
      drawing: four(await detail()),
      assignees: f.hub.db.prepare('SELECT reviewer_id FROM drawing_assignees WHERE drawing_id=? ORDER BY reviewer_id').all(D),
      remarks: f.hub.db.prepare('SELECT id,content,created_at,resolved FROM drawing_remarks WHERE drawing_id=? ORDER BY id').all(D),
      tracker: f.hub.db.prepare('SELECT reviewer_id,done,done_at FROM review_tracker WHERE project_id=? AND drawing_id=? ORDER BY reviewer_id').all(P, D),
      history: f.hub.db.prepare('SELECT id,content,created_at FROM drawing_status_history WHERE drawing_id=? ORDER BY id').all(D),
      project: f.hub.db.prepare('SELECT * FROM projects WHERE id=?').get(P),
    });
    const before = await state();

    // Sorted after P: P is restored first, then the malformed project fails and rolls P back.
    const invalid = {
      projects: [
        structuredClone(snapshot.projects[0]),
        { project: { id: 'proj-zz-invalid', name: 'Invalid', drawings: [{ id: 'dwg-invalid', status: 'Malformed status' }] } },
      ],
    };
    const rejected = await f.raw('/api/admin/api/import', 'POST', invalid);
    assert.equal(rejected.status, 400);
    assert.deepEqual(await state(), before);
    assert.equal(f.hub.db.prepare('SELECT 1 FROM projects WHERE id=?').get('proj-zz-invalid'), undefined);

    // Sorted before P: the new project is inserted first, then the ignored round update is caught by reverse verification.
    f.hub.db.exec("CREATE TRIGGER ignore_round_update BEFORE UPDATE OF current_round ON drawings WHEN NEW.id='dwg-002' BEGIN SELECT RAISE(IGNORE); END");
    const failing = {
      projects: [
        { project: { id: 'proj-aa-rollback-new', name: 'Should rollback', drawings: [{ id: 'dwg-rollback-new', title: 'No commit' }] } },
        structuredClone(snapshot.projects[0]),
      ],
    };
    const failed = await f.raw('/api/admin/api/import', 'POST', failing);
    assert.equal(failed.status, 409);
    const body = await failed.json();
    assert.match(String(body.error), /Snapshot restore verification failed/);
    assert.match(String(body.error), /currentRound/);
    assert.deepEqual(await state(), before);
    assert.equal(f.hub.db.prepare('SELECT 1 FROM projects WHERE id=?').get('proj-aa-rollback-new'), undefined);
    assert.equal(f.hub.db.prepare('SELECT 1 FROM drawings WHERE id=?').get('dwg-rollback-new'), undefined);
  } finally { await f.cleanup(); }
});

test('stale PCF snapshots are rejected by admin preflight with 409 and writer.save keeps authoritative round/workflow/APR', async () => {
  const f = await fixture();
  try {
    const P = 'proj-test-001', D = 'dwg-001', base = `/api/pcf/${P}/${D}/`;
    await f.call(base + 'create', 'POST', {});
    let live = await f.call(base + 'data');
    await f.call(base + 'ops', 'POST', { clientId: 'test', baseRev: live.rev, ops: [{ type: 'comment.add', id: 'comment1', roundIdNew: 'reply1' }] });
    live = await f.call(base + 'data');
    await f.call(base + 'ops', 'POST', {
      clientId: 'test', baseRev: live.rev,
      ops: [
        { type: 'roundRegister.set', round: 2, baseRev: 0, value: { revision: 'B' } },
        { type: 'project.set', field: 'currentRound', value: 2, baseRev: 0 },
        { type: 'comment.add', id: 'comment2', roundIdNew: 'reply2' },
      ],
    });
    f.hub.db.prepare("UPDATE drawings SET status='Waiting Reply',review_deadline=NULL WHERE project_id=? AND id=?").run(P, D);
    f.hub.db.prepare("UPDATE review_tracker SET done=1,done_at='2026-12-20T00:00:00.000Z' WHERE project_id=? AND drawing_id=? AND reviewer_id='engineer_a'").run(P, D);
    f.hub.db.prepare("INSERT INTO review_tracker(project_id,drawing_id,raw_drawing_ref,reviewer_id,done,done_at) VALUES(?,?,?,'__approved__',1,'2026-12-20T00:00:00.000Z') ON CONFLICT(project_id,drawing_id,reviewer_id) DO UPDATE SET done=excluded.done,done_at=excluded.done_at").run(P, D, D);

    const exported = await f.call('/api/admin/api/export');
    const entry = structuredClone(exported.projects.find((item: any) => item.project.id === P));
    assert.equal(entry.project.drawings.find((drawing: any) => drawing.id === D).hasPcf, true);

    // Matching authority imports cleanly and keeps the PCF round unchanged.
    const matched = await f.call('/api/admin/api/import', 'POST', { projects: [structuredClone(entry)] });
    assert.equal(matched.success, true);
    assert.equal(matched.conflicts, undefined);
    const row = () => f.hub.db.prepare('SELECT status,current_round,review_deadline,version,manual_comments_count,manual_open_comments_count,title,drawing_no FROM drawings WHERE id=?').get(D) as any;
    assert.equal(row().status, 'Waiting Reply');
    assert.equal(row().current_round, 'B');
    assert.equal(row().version, 'B');

    // PCF metadata (title/drawing_no) is still dual-written to the authoritative document.
    const rename = structuredClone(entry);
    const renamed = rename.project.drawings.find((drawing: any) => drawing.id === D);
    renamed.title = 'Restored PCF title';
    renamed.drawingNo = 'RESTORED-NO';
    assert.equal((await f.call('/api/admin/api/import', 'POST', { projects: [rename] })).success, true);
    assert.equal(row().title, 'Restored PCF title');
    assert.equal(row().drawing_no, 'RESTORED-NO');
    const doc = await f.call(base + 'data');
    assert.equal(doc.data.project.planTitle, 'Restored PCF title');
    assert.equal(doc.data.project.planNo, 'RESTORED-NO');
    assert.equal(doc.data.project.currentRound, 2);

    const state = async () => {
      const live = await f.call(base + 'data');
      return {
        row: row(),
        history: f.hub.db.prepare('SELECT id,content,created_at FROM drawing_status_history WHERE drawing_id=? ORDER BY id').all(D),
        tracker: f.hub.db.prepare('SELECT reviewer_id,done,done_at FROM review_tracker WHERE project_id=? AND drawing_id=? ORDER BY reviewer_id').all(P, D),
        pcf: { rev: live.rev, currentRound: live.data.project.currentRound, planNo: live.data.project.planNo, planTitle: live.data.project.planTitle },
      };
    };
    const beforeStale = await state();

    const staleDrawing = {
      ...entry.project.drawings.find((drawing: any) => drawing.id === D),
      title: 'Restored PCF title', drawingNo: 'RESTORED-NO',
      status: 'Reviewing', currentRound: 'A', version: 'A', manualCommentsCount: 0, manualOpenCommentsCount: 0,
      reviewDeadline: '2026-12-29T04:44:09.000Z',
      statusHistory: [
        ...entry.project.drawings.find((drawing: any) => drawing.id === D).statusHistory,
        { id: 'stale-round-history', content: 'Status: Waiting Reply -> Reviewing | Round: B -> C', createdAt: '2026-12-01T00:00:00.000Z' },
      ],
    };
    const staleTracker = {
      engineer_a: { done: 0, doneAt: null },
      senior_eng_c: { done: 0, doneAt: null },
      __approved__: { done: 0, doneAt: null },
    };
    const staleProject = { ...structuredClone(entry.project), drawings: entry.project.drawings.map((drawing: any) => drawing.id === D ? staleDrawing : drawing) };
    const staleTrackerMap = { ...entry.reviewTracker, [D]: staleTracker };

    const conflictResponse = await f.raw('/api/admin/api/import', 'POST', { projects: [{ project: staleProject, reviewTracker: staleTrackerMap }] });
    assert.equal(conflictResponse.status, 409);
    const conflictBody = await conflictResponse.json();
    assert.equal(conflictBody.code, 'IMPORT_CONFLICT');
    const conflict = conflictBody.conflicts.find((item: any) => item.projectId === P && item.id === D);
    assert.ok(conflict);
    for (const field of ['version', 'currentRound', 'manualCommentsCount', 'manualOpenCommentsCount', 'status', 'reviewDeadline', 'statusHistory', 'reviewTracker']) {
      assert.ok(conflict.fields.includes(field), 'missing conflict field ' + field);
    }
    assert.deepEqual(await state(), beforeStale);

    // writer.save remains compatible (ok) while skipping stale-round workflow/APR and keeping PCF authority.
    const verification = await f.hub.writer.save(P, staleProject, staleTrackerMap, 'import');
    assert.equal(verification.ok, true);
    const saveConflict = verification.conflicts?.find(item => item.id === D);
    assert.ok(saveConflict);
    for (const field of ['version', 'currentRound', 'manualCommentsCount', 'manualOpenCommentsCount', 'status', 'reviewDeadline', 'reviewTracker']) {
      assert.ok(saveConflict.fields.includes(field), 'missing writer.save conflict field ' + field);
    }
    assert.deepEqual(await state(), beforeStale);
  } finally { await f.cleanup(); }
});

test('M6 & M7: admin import rejects missing live PCF drawings and same-round PCF workflow/tracker mismatches with 409', async () => {
  const f = await fixture();
  try {
    const P = 'proj-test-001', D = 'dwg-001', base = `/api/pcf/${P}/${D}/`;
    await f.call(base + 'create', 'POST', {});
    f.hub.db.prepare("UPDATE drawings SET status='Waiting Reply',review_deadline='2026-12-30T00:00:00.000Z' WHERE project_id=? AND id=?").run(P, D);
    f.hub.db.prepare("UPDATE review_tracker SET done=1,done_at='2026-12-20T00:00:00.000Z' WHERE project_id=? AND drawing_id=? AND reviewer_id='engineer_a'").run(P, D);
    const exported = await f.call('/api/admin/api/export');
    const entry = structuredClone(exported.projects.find((item: any) => item.project.id === P));
    const snapshotBefore = () => ({
      drawing: f.hub.db.prepare('SELECT id,status,current_round,review_deadline,version,manual_comments_count,manual_open_comments_count FROM drawings WHERE project_id=? AND id=?').get(P, D),
      pcfIndex: f.hub.db.prepare('SELECT drawing_id,rev FROM pcf_index WHERE project_id=? AND drawing_id=?').get(P, D),
      history: f.hub.db.prepare('SELECT id,content,created_at FROM drawing_status_history WHERE drawing_id=? ORDER BY id').all(D),
      tracker: f.hub.db.prepare('SELECT reviewer_id,done,done_at FROM review_tracker WHERE project_id=? AND drawing_id=? ORDER BY reviewer_id').all(P, D),
    });
    const before = snapshotBefore();

    // M6: snapshot omitting live PCF drawing dwg-001 must be rejected with 409 and leave drawings + pcf_index intact.
    const omitted = structuredClone(entry);
    omitted.project.drawings = omitted.project.drawings.filter((d: any) => d.id !== D);
    const missingResp = await f.raw('/api/admin/api/import', 'POST', { projects: [omitted] });
    assert.equal(missingResp.status, 409);
    const missingBody = await missingResp.json();
    assert.equal(missingBody.code, 'IMPORT_CONFLICT');
    assert.ok(missingBody.conflicts.some((c: any) => c.projectId === P && c.id === D && c.fields.includes('missingFromSnapshot')));
    assert.deepEqual(snapshotBefore(), before);

    // M7: same-round PCF snapshot differing only in status, reviewDeadline, statusHistory, or reviewTracker must be rejected with 409.
    const makeVariant = (mutate: (drawing: any, tracker: Record<string, any>) => void) => {
      const copy = structuredClone(entry);
      const drawing = copy.project.drawings.find((d: any) => d.id === D);
      copy.reviewTracker ||= {};
      copy.reviewTracker[D] ||= {};
      mutate(drawing, copy.reviewTracker[D]);
      return copy;
    };
    for (const [label, variant, expectedField] of [
      ['status', makeVariant(d => { d.status = 'Reviewing'; }), 'status'],
      ['reviewDeadline', makeVariant(d => { d.reviewDeadline = '2026-12-31T00:00:00.000Z'; }), 'reviewDeadline'],
      ['statusHistory', makeVariant(d => { d.statusHistory = [...(d.statusHistory || []), { id: 'extra-h', content: 'Status: Waiting Reply -> Reviewing', createdAt: '2026-12-21T00:00:00.000Z' }]; }), 'statusHistory'],
      ['reviewTracker', makeVariant((_d, t) => { t.engineer_a = { done: 0, doneAt: null }; }), 'reviewTracker'],
    ] as const) {
      const resp = await f.raw('/api/admin/api/import', 'POST', { projects: [variant] });
      assert.equal(resp.status, 409, label + ' mismatch should return 409');
      const body = await resp.json();
      assert.equal(body.code, 'IMPORT_CONFLICT');
      const conflict = body.conflicts.find((c: any) => c.projectId === P && c.id === D);
      assert.ok(conflict && conflict.fields.includes(expectedField), label + ' conflict should include ' + expectedField);
      assert.deepEqual(snapshotBefore(), before);
    }

    // M7: omitting reviewTracker for a PCF drawing that has live active sign-offs must also return 409.
    const omittedTracker = structuredClone(entry);
    delete omittedTracker.reviewTracker[D];
    const trackerResp = await f.raw('/api/admin/api/import', 'POST', { projects: [omittedTracker] });
    assert.equal(trackerResp.status, 409);
    const trackerBody = await trackerResp.json();
    assert.ok(trackerBody.conflicts.some((c: any) => c.projectId === P && c.id === D && c.fields.includes('reviewTracker')));
    assert.deepEqual(snapshotBefore(), before);
  } finally { await f.cleanup(); }
});
