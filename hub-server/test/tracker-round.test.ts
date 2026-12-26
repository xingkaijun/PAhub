import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { createStore } from 'zustand/vanilla';
import { createHub } from '../src/app.ts';
import { createKjxTestSigner, createKjxVerifier } from '../src/kjx-auth-client.ts';
import { readDrawing } from '../src/drawing-revision.ts';
import { parseHTML, replaceData } from '../src/pcf-storage.ts';
import { blankContent } from '../src/pcf-model.ts';
import { createProjectsApi } from '../../services/api/projectsApi';
import { createApiClient, ApiError } from '../../services/api/apiClient';
import { projectsApi } from '../../services/api/projectsApi';
import { createProjectSlice } from '../../store/projectSlice';
import { createReviewTrackerSlice } from '../../store/reviewTrackerSlice';
import { createUiSlice } from '../../store/uiSlice';
import { createPresenceSlice } from '../../store/presenceSlice';
import type { AppState } from '../../store/types';
import type { Drawing, Project } from '../../types';

const P = 'proj-test-001';
async function fixture() {
  const dir = await mkdtemp(path.join(tmpdir(),'pahub-tracker-round-'));
  const keys = { PORT:'0', AUTH_MODE:'legacy', PAHUB_DATA_DIR:dir, PAPC_DB_PATH:path.join(dir,'papc.db'), API_TOKEN:'', ADMIN_PASSWORD:'', PAHUB_BASIC_AUTH:'' };
  const prior = Object.fromEntries(Object.keys(keys).map(key => [key,process.env[key]]));
  Object.assign(process.env, keys);
  delete process.env.PCF_GRANT_SECRET;
  const hub = await createHub({ host:'127.0.0.1', middleware: (_req,_res,next)=>next() });
  hub.db.exec(await readFile(path.join(process.cwd(),'hub-server/test/fixtures/seed-test-data.sql'),'utf8'));
  const origin = 'http://127.0.0.1:' + hub.port;
  const request = async (route: string, method = 'GET', body?: unknown, expected = 200) => {
    const response = await fetch(origin + '/api/' + route, { method, ...(method==='GET' ? {} : { body: JSON.stringify(body), headers: {'Content-Type':'application/json'} }) });
    assert.equal(response.status, expected, await response.clone().text());
    return await response.json() as any;
  };
  const row = (id: string) => readDrawing(hub.db, P, id)!;
  const tracker = () => request('projects/'+P+'/review-tracker');
  const trackerRow = (id: string) => (hub.db.prepare('SELECT reviewer_id,done,done_at FROM review_tracker WHERE project_id=? AND drawing_id=? ORDER BY reviewer_id').all(P,id) as Array<{reviewer_id:unknown;done:unknown;done_at:unknown}>)
    .map(mark => ({ reviewer_id:String(mark.reviewer_id), done:Number(mark.done), done_at:mark.done_at==null ? null : String(mark.done_at) }));
  const setTracker = (id: string, entries: Record<string, unknown>) => request('projects/'+P+'/review-tracker','PUT',{[id]:entries});
  const apply = (batchId: string, status: string, ids: string[], expected = 200) =>
    request('projects/'+P+'/bulk-status','POST',{ batchId, status, rows: ids.map(id=>({ id, rev:row(id).rev })) },expected);
  const undo = (batchId: string, expected = 200) => request('projects/'+P+'/bulk-status/undo','POST',{ batchId },expected);
  const cleanup = async () => {
    await hub.close();
    await rm(dir,{recursive:true,force:true});
    for (const [key,value] of Object.entries(prior)) if (value===undefined) delete process.env[key]; else process.env[key]=value;
  };
  return { hub, origin, request, row, tracker, trackerRow, setTracker, apply, undo, cleanup };
}

test('R2 bulk: only entering a new round clears old sign-offs and APR; originals are recorded and subscribers notified', async () => {
  const f = await fixture();
  try {
    const doneAt = '2026-12-01T08:00:00.000Z';
    await f.setTracker('dwg-002', { engineer_b: { done: true, doneAt }, __approved__: { done: true, doneAt } });
    // Unrelated edits keep the round's sign-offs.
    await f.request('projects/'+P, 'PATCH', { updatedDrawings: [{ id:'dwg-002', changes:{ title:'Renamed without changing the round' } }] });
    assert.equal(f.row('dwg-002').title, 'Renamed without changing the round');
    assert.deepEqual(f.trackerRow('dwg-002'), [
      { reviewer_id:'__approved__', done:1, done_at:doneAt },
      { reviewer_id:'engineer_b', done:1, done_at:doneAt },
    ]);
    // Reviewing -> Waiting Reply stays in round A.
    await f.apply(randomUUID(),'Waiting Reply',['dwg-002']);
    assert.equal(f.row('dwg-002').status, 'Waiting Reply');
    assert.equal(f.row('dwg-002').currentRound, 'A');
    assert.equal(f.trackerRow('dwg-002').find(mark => mark.reviewer_id==='engineer_b')!.done, 1);
    // Waiting Reply -> Reviewing enters round B and clears every old mark, including APR and timestamps.
    const events: Array<{ drawingId: string; fields: string[] }> = [];
    const realtime = f.hub.pcf.realtime;
    const originalProjectChanged = realtime.projectChanged.bind(realtime);
    realtime.projectChanged = (projectId: string, drawingId: string, fields: string[]) => { events.push({ drawingId, fields }); originalProjectChanged(projectId, drawingId, fields); };
    const batchId = randomUUID();
    await f.apply(batchId,'Reviewing',['dwg-002']);
    const after = f.row('dwg-002');
    assert.equal(after.status, 'Reviewing');
    assert.equal(after.currentRound, 'B');
    assert.ok(after.statusHistory.some((entry: any) => String(entry.content).includes('Round: A -> B')), 'round history kept');
    assert.deepEqual(f.trackerRow('dwg-002'), [
      { reviewer_id:'__approved__', done:0, done_at:null },
      { reviewer_id:'engineer_b', done:0, done_at:null },
    ], 'no old-round sign-off or APR may leak into round B');
    assert.equal(f.trackerRow('dwg-001').find(mark => mark.reviewer_id==='engineer_a')!.done, 1, 'other drawings are untouched');
    assert.ok(events.some(event => event.drawingId==='dwg-002' && event.fields.includes('reviewTracker')), 'subscribers are notified about the cleared sign-offs');
    // The APPLY receipt records the original values, and the status audit keeps them too.
    const receiptRow = f.hub.db.prepare("SELECT detail FROM audit_log WHERE table_name='bulk_status' AND row_id=? AND action='APPLY'").get(batchId) as any;
    const receipt = JSON.parse(String(receiptRow.detail));
    assert.deepEqual(receipt.rows[0].trackerBefore.engineer_b, { done:true, doneAt });
    assert.deepEqual(receipt.rows[0].trackerBefore.__approved__, { done:true, doneAt });
    assert.deepEqual(receipt.rows[0].trackerAfter.engineer_b, { done:false, doneAt:null });
    const statusAudit = f.hub.db.prepare("SELECT detail FROM audit_log WHERE table_name='drawings' AND row_id='dwg-002' AND action='STATUS' ORDER BY id DESC LIMIT 1").get() as any;
    assert.deepEqual(JSON.parse(String(statusAudit.detail)).clearedSignoffs.__approved__, { done:true, doneAt });
  } finally { await f.cleanup(); }
});

test('R2 single status changes through the status endpoint and the project save clear old sign-offs on round advance', async () => {
  const f = await fixture();
  try {
    const doneAt = '2026-12-02T08:00:00.000Z';
    await f.setTracker('dwg-001', { engineer_a: { done: true, doneAt }, __approved__: { done: true, doneAt } });
    const historyBefore = f.row('dwg-001').statusHistory.length;
    await f.request('projects/'+P+'/drawings/dwg-001/status','POST',{ status:'Waiting Reply' });
    assert.equal(f.trackerRow('dwg-001').find(mark => mark.reviewer_id==='engineer_a')!.done, 1, 'Waiting Reply stays in round A');
    const advanced = await f.request('projects/'+P+'/drawings/dwg-001/status','POST',{ status:'Reviewing' });
    assert.equal(advanced.currentRound, 'B');
    const marks = f.trackerRow('dwg-001');
    assert.equal(marks.find(mark => mark.reviewer_id==='engineer_a')!.done, 0);
    assert.equal(marks.find(mark => mark.reviewer_id==='engineer_a')!.done_at, null);
    assert.equal(marks.find(mark => mark.reviewer_id==='__approved__')!.done, 0);
    assert.equal(marks.find(mark => mark.reviewer_id==='__approved__')!.done_at, null);
    assert.ok(f.row('dwg-001').statusHistory.length >= historyBefore + 2, 'status history retained');
    // The project save path (PATCH updatedDrawings.status) behaves the same for a non-PCF drawing.
    await f.setTracker('dwg-005', { engineer_a: { done: true, doneAt }, __approved__: { done: true, doneAt } });
    await f.request('projects/'+P,'PATCH',{ updatedDrawings:[{ id:'dwg-005', changes:{ status:'Waiting Reply' } }] });
    assert.equal(f.trackerRow('dwg-005').find(mark => mark.reviewer_id==='engineer_a')!.done, 1);
    await f.request('projects/'+P,'PATCH',{ updatedDrawings:[{ id:'dwg-005', changes:{ status:'Reviewing' } }] });
    assert.equal(f.row('dwg-005').currentRound, 'C');
    const five = f.trackerRow('dwg-005');
    assert.equal(five.find(mark => mark.reviewer_id==='engineer_a')!.done, 0);
    assert.equal(five.find(mark => mark.reviewer_id==='engineer_a')!.done_at, null);
    assert.equal(five.find(mark => mark.reviewer_id==='__approved__')!.done, 0);
    assert.equal(five.find(mark => mark.reviewer_id==='__approved__')!.done_at, null);
    // Only changing unrelated fields never resets sign-offs.
    await f.setTracker('dwg-005', { engineer_b: { done: true, doneAt } });
    await f.request('projects/'+P,'PATCH',{ updatedDrawings:[{ id:'dwg-005', changes:{ title:'Unrelated update' } }] });
    assert.equal(f.trackerRow('dwg-005').find(mark => mark.reviewer_id==='engineer_b')!.done, 1);
    assert.equal(f.trackerRow('dwg-005').find(mark => mark.reviewer_id==='engineer_b')!.done_at, doneAt);
  } finally { await f.cleanup(); }
});

test('R2 builder reply import that enters the next round clears old sign-offs and APR', async () => {
  const f = await fixture();
  try {
    const base = '/api/pcf/'+P+'/dwg-001/';
    const post = async (tail: string, body: any, expected = 200) => {
      const r = await fetch(f.origin + base + tail, { method:'POST', headers:{'Content-Type':'application/json'}, body: JSON.stringify(body) });
      assert.equal(r.status, expected, await r.clone().text());
      return await r.json() as any;
    };
    await post('create', {});
    const live = await (await fetch(f.origin + base + 'data')).json() as any;
    const commentId = randomUUID(), roundId = randomUUID();
    await post('ops', { clientId:'fixture', clientName:'test', baseRev: live.rev, batchId: randomUUID(), ops: [
      { type:'comment.add', id:commentId, roundIdNew:roundId },
      { type:'content.set', commentId, roundId, side:'owner', baseRev:0, value:{ ...blankContent(), text:'Owner note' } },
    ] });
    const exported = await post('exports', {});
    const html = await fetch(f.origin + base + 'exports/' + exported.exportId + '/download').then(r => r.text());
    const doneAt = '2026-12-03T08:00:00.000Z';
    await f.setTracker('dwg-001', { engineer_a: { done: true, doneAt }, __approved__: { done: true, doneAt } });
    await f.request('projects/'+P+'/drawings/dwg-001/status','POST',{ status:'Waiting Reply' });
    assert.equal(f.trackerRow('dwg-001').find(mark => mark.reviewer_id==='engineer_a')!.done, 1);
    const replyDoc = parseHTML(html);
    replyDoc.comments[0].rounds[0].reply = { ...blankContent(), text:'Builder reply', html:'Builder reply' };
    const form = new FormData();
    form.append('files', new Blob([replaceData(html, replyDoc)]), 'reply.html');
    const previewResponse = await fetch(f.origin + '/api/projects/'+P+'/builder-replies/preview', { method:'POST', body: form });
    assert.equal(previewResponse.status, 200, await previewResponse.clone().text());
    const preview = await previewResponse.json() as any;
    const file = preview.files.find((item: any) => item.drawingId==='dwg-001');
    assert.equal(file.statusNote, 'will change to Reviewing');
    const applied = await f.request('projects/'+P+'/builder-replies/'+preview.importSetId+'/apply','POST',{ fileIds:[file.id], batchId: randomUUID() });
    assert.equal(applied.results[0].category, 'applied');
    assert.equal(f.row('dwg-001').status, 'Reviewing');
    assert.equal(f.row('dwg-001').currentRound, 'B');
    const marks = f.trackerRow('dwg-001');
    assert.equal(marks.find(mark => mark.reviewer_id==='engineer_a')!.done, 0);
    assert.equal(marks.find(mark => mark.reviewer_id==='engineer_a')!.done_at, null);
    assert.equal(marks.find(mark => mark.reviewer_id==='__approved__')!.done, 0);
    assert.equal(marks.find(mark => mark.reviewer_id==='__approved__')!.done_at, null);
  } finally { await f.cleanup(); }
});

test('R2 direct PCF edits and history restores that change the round never inherit the previous round sign-offs', async () => {
  const f = await fixture();
  try {
    const base = '/api/pcf/'+P+'/dwg-001/';
    const post = async (pathname: string, body: any, expected = 200) => {
      const r = await fetch(f.origin + pathname, { method:'POST', headers:{'Content-Type':'application/json'}, body: JSON.stringify(body) });
      assert.equal(r.status, expected, await r.clone().text());
      return await r.json() as any;
    };
    const postPcf = (tail: string, body: any) => post(base + tail, body);
    await postPcf('create', {});
    const doneAt = '2026-12-04T08:00:00.000Z';
    await f.setTracker('dwg-001', { engineer_a: { done: true, doneAt }, __approved__: { done: true, doneAt } });
    let live = await (await fetch(f.origin + base + 'data')).json() as any;
    const revA = live.rev;
    // Direct PCF edit advances project.currentRound without going through drawing-status.
    const raised = await postPcf('ops', { clientId:'fixture', baseRev: live.rev, batchId: randomUUID(), ops:[{ type:'project.set', field:'currentRound', baseRev:0, value:2 }] });
    assert.equal(raised.data.project.currentRound, 2);
    assert.equal(f.row('dwg-001').currentRound, 'B');
    let marks = f.trackerRow('dwg-001');
    assert.equal(marks.find(mark => mark.reviewer_id==='engineer_a')!.done, 0);
    assert.equal(marks.find(mark => mark.reviewer_id==='engineer_a')!.done_at, null);
    assert.equal(marks.find(mark => mark.reviewer_id==='__approved__')!.done, 0);
    assert.equal(marks.find(mark => mark.reviewer_id==='__approved__')!.done_at, null);
    const pcfAudit = f.hub.db.prepare("SELECT detail FROM audit_log WHERE table_name='drawings' AND row_id='dwg-001' AND action='COMMENTS' AND detail LIKE '%clearedSignoffs%' ORDER BY id DESC LIMIT 1").get() as any;
    assert.equal(!!pcfAudit, true);
    assert.deepEqual(JSON.parse(String(pcfAudit.detail)).clearedSignoffs.engineer_a, { done:true, doneAt });
    // Sign in round B, then restore a history snapshot from round A: round A must start unsigned.
    await f.setTracker('dwg-001', { engineer_b: { done: true, doneAt }, __approved__: { done: true, doneAt } });
    live = raised;
    const restored = await postPcf('history/' + revA + '/restore', { baseRev: live.rev, clientId:'restorer' });
    assert.equal(restored.data.project.currentRound, 1);
    assert.equal(f.row('dwg-001').currentRound, 'A');
    marks = f.trackerRow('dwg-001');
    const restoredMarks = marks.filter(mark => mark.reviewer_id==='engineer_b' || mark.reviewer_id==='__approved__');
    assert.ok(restoredMarks.length > 0);
    for (const mark of restoredMarks) {
      assert.equal(mark.done, 0);
      assert.equal(mark.done_at, null);
    }
  } finally { await f.cleanup(); }
});

test('R2 bulk Undo restores the old round and sign-offs, and refuses once someone signed the new round', async () => {
  const f = await fixture();
  try {
    const doneAt = '2026-12-05T08:00:00.000Z';
    await f.setTracker('dwg-002', { engineer_b: { done: true, doneAt }, __approved__: { done: true, doneAt } });
    await f.apply(randomUUID(),'Waiting Reply',['dwg-002']);
    const batchId = randomUUID();
    await f.apply(batchId,'Reviewing',['dwg-002']);
    assert.equal(f.row('dwg-002').currentRound, 'B');
    assert.equal(f.trackerRow('dwg-002').every(mark => mark.done===0 && mark.done_at===null), true);
    // Undo returns to round A with the original sign-offs restored and keeps audit history.
    await f.undo(batchId);
    const afterUndo = f.row('dwg-002');
    assert.equal(afterUndo.status, 'Waiting Reply');
    assert.equal(afterUndo.currentRound, 'A');
    const restored = f.trackerRow('dwg-002');
    assert.deepEqual(restored, [
      { reviewer_id:'__approved__', done:1, done_at:doneAt },
      { reviewer_id:'engineer_b', done:1, done_at:doneAt },
    ]);
    assert.ok(afterUndo.statusHistory.some((entry: any) => String(entry.content).includes('Undo bulk status')));
    assert.equal((f.hub.db.prepare("SELECT COUNT(*) AS n FROM audit_log WHERE table_name='bulk_status' AND row_id=? AND action IN ('APPLY','UNDO')").get(batchId) as any).n, 2);
    // Enter round B again, sign in it, and check Undo refuses to overwrite the new sign-off.
    const secondBatch = randomUUID();
    await f.apply(secondBatch,'Reviewing',['dwg-002']);
    assert.equal(f.row('dwg-002').currentRound, 'B');
    await f.request('projects/'+P+'/review-tracker','PUT',{ tracker:{ 'dwg-002':{ engineer_b:{ done:true } } }, expectedRounds:{ 'dwg-002':'B' } });
    const refused = await f.request('projects/'+P+'/bulk-status/undo','POST',{ batchId: secondBatch },409);
    assert.match(refused.error, /new round|sign-off/i);
    assert.equal(f.row('dwg-002').currentRound, 'B');
    assert.equal(f.row('dwg-002').status, 'Reviewing');
    assert.equal(f.trackerRow('dwg-002').find(mark => mark.reviewer_id==='engineer_b')!.done, 1, 'new sign-off kept');
    // Once the new round mark is withdrawn the Undo succeeds again and restores round A and its sign-offs.
    await f.request('projects/'+P+'/review-tracker','PUT',{ tracker:{ 'dwg-002':{ engineer_b:{ done:false } } }, expectedRounds:{ 'dwg-002':'B' } });
    await f.undo(secondBatch);
    assert.equal(f.row('dwg-002').currentRound, 'A');
    assert.equal(f.row('dwg-002').status, 'Waiting Reply');
    assert.deepEqual(f.trackerRow('dwg-002'), [
      { reviewer_id:'__approved__', done:1, done_at:doneAt },
      { reviewer_id:'engineer_b', done:1, done_at:doneAt },
    ]);
  } finally { await f.cleanup(); }
});

test('R2 entering a new round rolls back the round change if clearing sign-offs fails', async () => {
  const f = await fixture();
  try {
    const doneAt = '2026-12-06T08:00:00.000Z';
    await f.setTracker('dwg-002', { engineer_b: { done: true, doneAt }, __approved__: { done: true, doneAt } });
    await f.apply(randomUUID(),'Waiting Reply',['dwg-002']);
    f.hub.db.exec("CREATE TRIGGER fail_signoff_clear BEFORE UPDATE ON review_tracker BEGIN SELECT RAISE(ABORT,'simulated sign-off clear failure'); END");
    const batchId = randomUUID();
    await f.apply(batchId,'Reviewing',['dwg-002'],500);
    assert.equal(f.row('dwg-002').status, 'Waiting Reply');
    assert.equal(f.row('dwg-002').currentRound, 'A');
    assert.equal(f.trackerRow('dwg-002').find(mark => mark.reviewer_id==='engineer_b')!.done, 1);
    assert.equal((f.hub.db.prepare("SELECT COUNT(*) AS n FROM audit_log WHERE table_name='bulk_status' AND row_id=?").get(batchId) as any).n, 0);
  } finally { await f.cleanup(); }
});

test('R2 round-scoped tracker PUT rejects stale rounds and malformed envelopes, while legacy PUT still works', async () => {
  const f = await fixture();
  try {
    const doneAt = '2026-12-07T08:00:00.000Z';
    // Legacy raw tracker body is unchanged.
    assert.equal((await f.setTracker('dwg-002', { engineer_b: { done: true, doneAt } })).success, true);
    assert.equal(f.trackerRow('dwg-002').find(mark => mark.reviewer_id==='engineer_b')!.done, 1);
    // Round-scoped write matching the current round succeeds.
    await f.request('projects/'+P+'/review-tracker','PUT',{ tracker:{ 'dwg-002':{ engineer_b:{ done:false } } }, expectedRounds:{ 'dwg-002':'A' } });
    assert.equal(f.trackerRow('dwg-002').find(mark => mark.reviewer_id==='engineer_b')!.done, 0);
    // Malformed envelopes are a 400 and never fall back to a legacy write.
    for (const bad of [
      { tracker:{ 'dwg-002':{ engineer_b:{ done:true } } }, expectedRounds:[] },
      { tracker:{ 'dwg-002':{ engineer_b:{ done:true } } }, expectedRounds:null },
      { tracker:{ 'dwg-002':{ engineer_b:{ done:true } } }, expectedRounds:{ 'dwg-002':{ round:'A' } } },
      { tracker:{ 'dwg-002':{ engineer_b:{ done:true } } }, expectedRounds:{} },
      { tracker:null, expectedRounds:{ 'dwg-002':'A' } },
      { expectedRounds:'A' },
      { tracker:{ 'dwg-002':{ engineer_b:{ done:true } } }, expectedRounds:{ 'dwg-002':'A' }, extra:1 },
    ]) {
      const response = await f.request('projects/'+P+'/review-tracker','PUT', bad, 400);
      assert.ok(response.error);
      assert.equal(f.trackerRow('dwg-002').find(mark => mark.reviewer_id==='engineer_b')!.done, 0, 'rejected envelope wrote nothing');
    }
    // Once the drawing enters round B a late click carrying round A is rejected with a structured conflict.
    await f.apply(randomUUID(),'Waiting Reply',['dwg-002']);
    await f.apply(randomUUID(),'Reviewing',['dwg-002']);
    assert.equal(f.row('dwg-002').currentRound, 'B');
    const stale = await f.request('projects/'+P+'/review-tracker','PUT',{ tracker:{ 'dwg-002':{ engineer_b:{ done:true, doneAt } } }, expectedRounds:{ 'dwg-002':'A' } },409);
    assert.equal(stale.code, 'TRACKER_ROUND_STALE');
    assert.deepEqual(stale.drawingIds, ['dwg-002']);
    assert.equal(f.trackerRow('dwg-002').find(mark => mark.reviewer_id==='engineer_b')!.done, 0, 'stale round write wrote nothing');
    // The same click sent for the current round succeeds.
    await f.request('projects/'+P+'/review-tracker','PUT',{ tracker:{ 'dwg-002':{ engineer_b:{ done:true } } }, expectedRounds:{ 'dwg-002':'B' } });
    assert.equal(f.trackerRow('dwg-002').find(mark => mark.reviewer_id==='engineer_b')!.done, 1);
    // Client API wraps round-scoped writes and surfaces the server's stale-round conflict as an ApiError.
    const repository = createProjectsApi(createApiClient({ baseUrl: f.origin + '/api', token:'' }));
    await f.apply(randomUUID(),'Waiting Reply',['dwg-002']);
    await f.apply(randomUUID(),'Reviewing',['dwg-002']);
    assert.equal(f.row('dwg-002').currentRound, 'C');
    await assert.rejects(
      repository.saveReviewTracker(P, { 'dwg-002':{ engineer_b:{ done:true } } }, undefined, { 'dwg-002':'B' }),
      (error: unknown) => error instanceof ApiError && error.status===409 && error.data?.code==='TRACKER_ROUND_STALE',
    );
    assert.equal(f.trackerRow('dwg-002').find(mark => mark.reviewer_id==='engineer_b')!.done, 0);
  } finally { await f.cleanup(); }
});

function storeFixture() {
  const store = createStore<AppState>()((...args)=>({...createProjectSlice(...args),...createReviewTrackerSlice(...args),...createUiSlice(...args),...createPresenceSlice(...args)}));
  const drawing = { id:'d', customId:'001', drawingNo:'D1', title:'Drawing', status:'Reviewing', currentRound:'A', assignees:['manager'], remarks:[], remarksVersion:0, statusHistory:[], logs:[], version:'0', rev:'r1', manualCommentsCount:0, manualOpenCommentsCount:0 } as unknown as Drawing;
  const conf = {...store.getState().data.settings, reviewers:[], disciplineDefaults:{}};
  const project = { id:'p', name:'Project', conf, drawings:[drawing] } as Project;
  store.setState({ activeProjectId:'p', isEditMode:true, session:{ mode:'kjx', admin:false, requiresPassword:false, user:{ id:'manager', username:'manager', name:'Manager', title:null, disciplines:[], role:'manager' }, permissions:['drawing.update','project.settings'] }, projectNotice:null, data:{...store.getState().data, projects:[project]}, reviewTracker:{ d:{ manager:{ done:false } } }, trackerWrites:{}, _dirtyTracker:false, _dirtyTrackerDrawingIds:new Set() });
  return store;
}
const flush = async () => { await new Promise(resolve => setImmediate(resolve)); await new Promise(resolve => setTimeout(resolve, 0)); };

test('R2 client: toggles and retries carry the original round and other errors keep their ordinary retry', async () => {
  const store = storeFixture();
  const saved = projectsApi.saveReviewTracker, loaded = projectsApi.loadReviewTracker, loadedDrawings = projectsApi.loadDrawings;
  const sent: Array<{ data: any; rounds: any }> = [];
  try {
    let mode: 'offline' | 'forbidden' = 'offline';
    projectsApi.saveReviewTracker = (async (_projectId: string, data: any, _signal?: AbortSignal, rounds?: any) => {
      sent.push({ data, rounds });
      throw new Error(mode==='offline' ? 'offline' : 'forbidden');
    }) as typeof projectsApi.saveReviewTracker;
    projectsApi.loadReviewTracker = (async () => { throw new Error('read offline'); }) as typeof projectsApi.loadReviewTracker;
    const key = JSON.stringify(['p','d','manager']);
    store.getState().toggleAssigneeDone('d','manager');
    await flush();
    assert.deepEqual(sent[0], { data:{ d:{ manager:{ done:true, doneAt: sent[0].data.d.manager.doneAt } } }, rounds:{ d:'A' } }, 'the first request is bound to round A');
    assert.ok(sent[0].data.d.manager.doneAt);
    assert.equal(store.getState().trackerWrites[key].phase, 'failed', 'offline keeps the intent for retry instead of hanging in saving');
    assert.equal(store.getState().trackerWrites[key].done, true);
    // A non-stale server error is not treated as success or silently dropped.
    mode = 'forbidden';
    projectsApi.saveReviewTracker = (async (_projectId: string, data: any, _signal?: AbortSignal, rounds?: any) => {
      sent.push({ data, rounds });
      throw new ApiError('forbidden',403,{ ok:false });
    }) as typeof projectsApi.saveReviewTracker;
    assert.equal(await store.getState().retryTrackerWrite(key), false);
    assert.equal(store.getState().trackerWrites[key]?.phase, 'failed', '403 keeps the original retryable intent');
    assert.equal(store.getState().projectNotice, null);
    // The page has refreshed to round B meanwhile; the retry still carries the original round A.
    store.setState(state => ({ data:{ ...state.data, projects: state.data.projects.map(project => ({ ...project, drawings: project.drawings.map(drawing => ({ ...drawing, currentRound:'B' })) })) } }));
    const staleCalls: any[] = [];
    let loads = 0;
    projectsApi.saveReviewTracker = (async (_projectId: string, data: any, _signal?: AbortSignal, rounds?: any) => {
      staleCalls.push({ data, rounds });
      throw new ApiError('The review round changed. Reload the tracker before saving these sign-offs.',409,{ code:'TRACKER_ROUND_STALE', drawingIds:['d'] });
    }) as typeof projectsApi.saveReviewTracker;
    projectsApi.loadDrawings = (async (_projectId: string, ids: string[]) => {
      loads++;
      assert.deepEqual(ids, ['d']);
      return { drawings:[{ ...(store.getState().data.projects[0].drawings[0]), currentRound:'B', rev:'r2' }], missing:[], reviewTracker:{ d:{ manager:{ done:false } } } };
    }) as typeof projectsApi.loadDrawings;
    assert.equal(await store.getState().retryTrackerWrite(key), false, 'the stale attempt reports failure rather than false success');
    await flush();
    assert.deepEqual(staleCalls[0].rounds, { d:'A' }, 'retry stays bound to the round captured at click time');
    assert.equal(store.getState().trackerWrites[key], undefined, 'the obsolete intent is removed so later saves are not blocked');
    const notice = store.getState().projectNotice!;
    assert.equal(notice.projectId, 'p');
    assert.match(notice.message, /round changed/i);
    assert.match(notice.message, /not applied/i);
    assert.equal(loads, 1, 'the affected drawing and sign-offs are refreshed');
    assert.equal(store.getState().reviewTracker.d.manager.done, false, 'the cleared new-round mark replaces the stale local view');
    assert.equal(store.getState().data.projects[0].drawings[0].currentRound, 'B');
    assert.equal(await store.getState().saveProject('p'), true, 'a later save is not blocked by the dropped intent');
  } finally {
    projectsApi.saveReviewTracker = saved;
    projectsApi.loadReviewTracker = loaded;
    projectsApi.loadDrawings = loadedDrawings;
  }
});

test('R2 client: a stale-round tracker write makes the save attempt return false, then clears', async () => {
  const store = storeFixture();
  const savedPut = projectsApi.saveReviewTracker, savedRead = projectsApi.loadReviewTracker, savedDelta = projectsApi.saveDelta, savedLoadDrawings = projectsApi.loadDrawings;
  try {
    const key = JSON.stringify(['p','d','manager']);
    store.setState({ trackerWrites:{ [key]:{ projectId:'p', drawingId:'d', assignee:'manager', round:'A', done:true, doneAt:'2026-12-08T08:00:00.000Z', phase:'failed' } } });
    store.getState().updateDrawing('d',{ title:'Unsaved edit' });
    let deltas = 0;
    projectsApi.saveReviewTracker = (async () => { throw new ApiError('round moved',409,{ code:'TRACKER_ROUND_STALE', drawingIds:['d'] }); }) as typeof projectsApi.saveReviewTracker;
    projectsApi.loadReviewTracker = savedRead;
    projectsApi.saveDelta = (async () => {
      deltas++;
      const saved = { ...(store.getState().data.projects[0].drawings[0]), rev:'r3' };
      return { success:true, verification:{ ok:true, checked:0, mismatched:[] }, drawings:[saved] };
    }) as typeof projectsApi.saveDelta;
    projectsApi.loadDrawings = (async () => ({ drawings:[{ ...(store.getState().data.projects[0].drawings[0]), currentRound:'B', rev:'r2', title:'Drawing' }], missing:[], reviewTracker:{ d:{ manager:{ done:false } } } })) as typeof projectsApi.loadDrawings;
    const attempt = await store.getState().saveProject('p',{ manual:true });
    await flush();
    assert.equal(attempt, false, 'the stale mark was not saved: this attempt must not report success');
    assert.equal(deltas, 0, 'the pending save stops so the user can review the refreshed state');
    assert.equal(store.getState().trackerWrites[key], undefined);
    assert.match(store.getState().projectNotice!.message, /not applied/i);
    assert.equal(store.getState().data.projects[0].drawings[0].currentRound, 'B');
    assert.equal(store.getState().data.projects[0].drawings[0].title, 'Unsaved edit', 'the unsaved drawing edit is preserved by the targeted refresh');
    // The stale intent is gone, so the next save can proceed normally.
    projectsApi.saveReviewTracker = savedPut;
    const next = await store.getState().saveProject('p',{ manual:true });
    assert.equal(next, true);
    assert.equal(deltas, 1);
  } finally {
    projectsApi.saveReviewTracker = savedPut;
    projectsApi.loadReviewTracker = savedRead;
    projectsApi.saveDelta = savedDelta;
    projectsApi.loadDrawings = savedLoadDrawings;
  }
});

test('R2 M3: KJX authorizeTracker runs before stale-round check and failed tracker PUT emits no realtime events', async () => {
  const dir = await mkdtemp(path.join(tmpdir(), 'pahub-tracker-m3-'));
  const keys = { PORT:'0', AUTH_MODE:'kjx', PAHUB_DATA_DIR:dir, PAPC_DB_PATH:path.join(dir,'papc.db'), API_TOKEN:'', ADMIN_PASSWORD:'', PAHUB_BASIC_AUTH:'', PAHUB_PUBLIC_ORIGIN:'https://pahub.kjxing.com' };
  const prior = Object.fromEntries(Object.keys(keys).map(key => [key, process.env[key]]));
  Object.assign(process.env, keys);
  delete process.env.PCF_GRANT_SECRET;
  const signer = createKjxTestSigner();
  const verifier = createKjxVerifier({ jwksUrl:'http://kjx.test/jwks', issuer:'https://auth.kjxing.com', audience:'pahub', fetch:signer.fetch });
  const hub = await createHub({ host:'127.0.0.1', verifier });
  try {
    hub.db.exec(await readFile(path.join(process.cwd(), 'hub-server/test/fixtures/seed-test-data.sql'), 'utf8'));
    hub.db.prepare('INSERT OR IGNORE INTO project_team_reviewers VALUES(?,?)').run(P, 'rev-1');
    hub.db.prepare('INSERT OR IGNORE INTO project_team_reviewers VALUES(?,?)').run(P, 'mgr-1');
    hub.db.prepare('INSERT OR IGNORE INTO drawing_assignees(drawing_id,reviewer_id) VALUES(?,?)').run('dwg-001', 'rev-1');
    hub.db.prepare("UPDATE drawings SET current_round='B' WHERE project_id=? AND id='dwg-002'").run(P);
    const origin = 'http://127.0.0.1:' + hub.port;
    const put = (sub: string, role: string, body: unknown) => fetch(origin + '/api/projects/' + P + '/review-tracker', {
      method: 'PUT',
      headers: {
        'Content-Type': 'application/json',
        Origin: 'https://pahub.kjxing.com',
        'X-Auth-Token': signer.signUser('pahub', { sub, username: sub, name: sub, role }),
      },
      body: JSON.stringify(body),
    });
    // Unassigned reviewer sending a stale round must receive 403, not 409 TRACKER_ROUND_STALE.
    const probe = await put('rev-1', 'reviewer', { tracker: { 'dwg-002': { engineer_b: { done: true } } }, expectedRounds: { 'dwg-002': 'A' } });
    assert.equal(probe.status, 403);
    // Reviewer trying to toggle APR with a stale round must also receive 403.
    const aprProbe = await put('rev-1', 'reviewer', { tracker: { 'dwg-001': { __approved__: { done: true } } }, expectedRounds: { 'dwg-001': 'Z' } });
    assert.equal(aprProbe.status, 403);
    // A multi-drawing PUT that rolls back on the second entry must emit zero realtime notifications.
    const events: Array<{ drawingId: string; fields: string[] }> = [];
    const realtime = hub.pcf.realtime;
    const origChanged = realtime.projectChanged.bind(realtime);
    realtime.projectChanged = (projectId: string, drawingId: string, fields: string[]) => { events.push({ drawingId, fields }); origChanged(projectId, drawingId, fields); };
    const failed = await put('mgr-1', 'manager', {
      'dwg-001': { 'rev-1': { done: true } },
      'dwg-002': { engineer_b: 'malformed-entry' },
    });
    assert.equal(failed.status, 400);
    assert.equal(events.length, 0, 'rolled-back tracker PUT must not broadcast realtime notifications');
    assert.equal((hub.db.prepare("SELECT done FROM review_tracker WHERE project_id=? AND drawing_id='dwg-001' AND reviewer_id='rev-1'").get(P) as any), undefined);
  } finally {
    await hub.close();
    await rm(dir, { recursive: true, force: true });
    for (const [key, value] of Object.entries(prior)) if (value === undefined) delete process.env[key]; else process.env[key] = value;
  }
});
