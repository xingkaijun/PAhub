import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { createHub } from '../src/app.ts';
import { readDrawing } from '../src/drawing-revision.ts';
import { resolveDrawings } from '../../lib/command-targets';
import { projectsApi } from '../../services/api/projectsApi';
import { ApiError } from '../../services/api/apiClient';
import type { Drawing, Project } from '../../types';

const P = 'proj-test-001';
async function fixture() {
  const dir = await mkdtemp(path.join(tmpdir(),'pahub-workflow-repair-'));
  const keys = { PORT:'0', AUTH_MODE:'legacy', PAHUB_DATA_DIR:dir, PAPC_DB_PATH:path.join(dir,'papc.db'), API_TOKEN:'', ADMIN_PASSWORD:'', PAHUB_BASIC_AUTH:'' };
  const prior = Object.fromEntries(Object.keys(keys).map(key => [key,process.env[key]]));
  Object.assign(process.env, keys);
  const hub = await createHub({ host:'127.0.0.1', middleware: (_req,_res,next)=>next() });
  hub.db.exec(await readFile('hub-server/test/fixtures/seed-test-data.sql','utf8'));
  const request = async (route: string, method = 'POST', body: unknown = {}, expected = 200) => {
    const response = await fetch('http://127.0.0.1:' + hub.port + '/api/' + route, {
      method, ...(method==='GET' ? {} : { body: JSON.stringify(body), headers: {'Content-Type':'application/json'} }),
    });
    assert.equal(response.status, expected, await response.clone().text());
    return await response.json();
  };
  const row = (id = 'dwg-001') => readDrawing(hub.db,P,id)!;
  const apply = (batchId: string, status: string, ids: string[], expected = 200) =>
    request('projects/'+P+'/bulk-status','POST',{ batchId, status, rows: ids.map(id=>({ id, rev:row(id).rev })) },expected);
  const undo = (batchId: string, expected = 200) => request('projects/'+P+'/bulk-status/undo','POST',{ batchId },expected);
  const cleanup = async () => {
    await hub.close();
    await rm(dir,{recursive:true,force:true});
    for (const [key,value] of Object.entries(prior)) if (value===undefined) delete process.env[key]; else process.env[key]=value;
  };
  return { hub, request, row, apply, undo, cleanup };
}

test('bulk waiting and Undo preserve exact original status, round and review deadline; request replay is idempotent',async()=>{
  const f=await fixture();
  try {
    const before = f.row();
    const batchId = randomUUID();
    const body = { batchId, status:'Waiting Reply', rows:[{ id:before.id,rev:before.rev }] };
    await f.request('projects/'+P+'/bulk-status','POST',body);
    assert.equal(f.row().status,'Waiting Reply');
    await f.request('projects/'+P+'/bulk-status','POST',body);
    await f.undo(batchId);
    await f.undo(batchId);
    const actual=f.row();
    assert.deepEqual([actual.status,actual.currentRound,actual.reviewDeadline],[before.status,before.currentRound,before.reviewDeadline]);
    assert.equal(actual.statusHistory.length,before.statusHistory.length+2);
  } finally { await f.cleanup(); }
});

test('PCF round Undo removes only a register entry created by the batch and does not overwrite later edits',async()=>{
  const f=await fixture();
  try {
    await f.request('pcf/'+P+'/dwg-001/create');
    f.hub.db.prepare("UPDATE drawings SET status='Waiting Reply',review_deadline=NULL WHERE id='dwg-001'").run();
    const id=randomUUID();
    await f.apply(id,'Reviewing',['dwg-001']);
    assert.equal(f.row().currentRound,'B');
    await f.undo(id);
    const pc=await f.request('pcf/'+P+'/dwg-001/data','GET');
    assert.equal(f.row().status,'Waiting Reply');
    assert.equal(pc.data.project.currentRound,1);
    assert.deepEqual(pc.data.roundRegister.map((r: {round:number})=>r.round),[1]);
    const subsequent=randomUUID();
    await f.apply(subsequent,'Approved',['dwg-001','dwg-002']);
    await f.request('projects/'+P,'PATCH',{updatedDrawings:[{id:'dwg-002',changes:{title:'Later edit'}}]});
    await f.undo(subsequent,409);
    assert.equal(f.row().status,'Approved','all rows unchanged if even one is stale');
    assert.equal(f.row('dwg-002').title,'Later edit');
  } finally { await f.cleanup(); }
});

test('exact drawing-number and cross-field collisions never silently pick a row', ()=>{
  const drawings=[{id:'1',customId:'ONE',drawingNo:'DUP'}, {id:'2',customId:'DUP',drawingNo:'DUP'}] as Drawing[];
  for (const list of [drawings,[...drawings].reverse()]) {
    const found=resolveDrawings(list,['DUP','ONE']);
    assert.deepEqual(found.ambiguous,['DUP']);
    assert.deepEqual(found.found.map(d=>d.id),['1']);
  }
});

const initial = { id:'d', customId:'D-01', rev:'r1', title:'Title', currentRound:'A', status:'Pending', assignees:['alice'], statusHistory:[] } as unknown as Drawing;
async function client() {
  const { useStore } = await import('../../store');
  const conf=useStore.getState().data.settings;
  const local={ id:'p', name:'P', conf, drawings:[{...initial}] } as Project;
  useStore.setState({ activeProjectId:'p', isEditMode:true, session:null, isLoading:false, reviewTracker:{}, bulkBusy:false, bulkUndo:null, pendingSaves:{}, saveStatuses:{}, trackerWrites:{},
    data:{...useStore.getState().data,projects:[local]}, _dirtyDrawingIds:new Set(), _dirtyDrawingFields:{}, _dirtyDrawingBase:{}, _deletedDrawingIds:new Set(), _dirtyConf:false, _dirtyConfBase:{}, _dirtyConfKeys:new Set(), _dirtyTracker:false, _dirtyTrackerDrawingIds:new Set() });
  return { useStore, local, row:()=>useStore.getState().data.projects[0].drawings[0] };
}

test('stale assignment Undo does not erase a later assignment',async()=>{
  const {useStore,row}=await client();
  await useStore.getState().applyBulkChange('Assigned Bob',[{id:'d',changes:{assignees:['alice','bob']}}]);
  useStore.getState().updateDrawing('d',{assignees:['alice','bob','carol']});
  await assert.rejects(useStore.getState().undoBulkChange(),/later edits were kept/);
  assert.deepEqual(row().assignees,['alice','bob','carol']);
});

test('failed Cloud Fetch preserves drawing and tracker drafts; backup cannot target another project',async()=>{
  const {useStore,row,local}=await client();
  useStore.getState().updateDrawing('d',{title:'Unsaved'});
  const oldProject=projectsApi.loadProject, oldTracker=projectsApi.loadReviewTracker;
  projectsApi.loadProject=async()=>local;
  projectsApi.loadReviewTracker=async()=>{throw Error('Tracker offline');};
  try {
    await assert.rejects(useStore.getState().discardUnsavedChanges('p'),/Tracker offline/);
    assert.equal(row().title,'Unsaved');
    assert.ok(useStore.getState().hasUnsavedChanges());
    assert.equal(useStore.getState().restoreProject({...local,id:'q'},{}),false);
  } finally { projectsApi.loadProject=oldProject; projectsApi.loadReviewTracker=oldTracker; }
});

test('late duplicate-ID response leaves the latest correction pending',async()=>{
  const {useStore,row}=await client();
  const oldSave=projectsApi.saveDelta, oldProject=projectsApi.loadProjectIfChanged, oldTracker=projectsApi.loadReviewTrackerIfChanged;
  let reject!: (e: Error)=>void, started!: ()=>void;
  const sent=new Promise<void>(r=>{started=r});
  projectsApi.saveDelta=async()=>{started();return new Promise((_resolve,r)=>{reject=r;});};
  projectsApi.loadProjectIfChanged=projectsApi.loadReviewTrackerIfChanged=async()=>null;
  try {
    useStore.getState().updateDrawing('d',{customId:'TAKEN'});
    const pending=useStore.getState().saveProject('p',{manual:true});
    await sent;
    useStore.getState().updateDrawing('d',{customId:'FREE'});
    reject(new ApiError('Duplicate ID',409,{code:'DUPLICATE_CUSTOM_ID',duplicates:[{id:'d',customId:'TAKEN'}]}));
    assert.equal(await pending,false);
    assert.equal(row().customId,'FREE');
    assert.ok(useStore.getState().hasUnsavedChanges());
    await useStore.getState().refreshProjectPreservingDirty('p');
  } finally { projectsApi.saveDelta=oldSave; projectsApi.loadProjectIfChanged=oldProject; projectsApi.loadReviewTrackerIfChanged=oldTracker; }
});

test('full and targeted reads are applied in the order in which they started',async()=>{
  const {useStore,row,local}=await client();
  const [oldProject,oldTracker,oldRows]=[projectsApi.loadProjectIfChanged,projectsApi.loadReviewTrackerIfChanged,projectsApi.loadDrawings];
  let release!: (p: Project)=>void;
  const fetched: string[]=[];
  projectsApi.loadProjectIfChanged=async()=>{fetched.push('full');return new Promise(r=>{release=r;});};
  projectsApi.loadReviewTrackerIfChanged=async()=>null;
  projectsApi.loadDrawings=async()=>{fetched.push('targeted');return {drawings:[{...initial,title:'Latest',rev:'r3'}],missing:[],reviewTracker:{}};};
  try {
    const a=useStore.getState().refreshProjectPreservingDirty('p');
    const b=useStore.getState().refreshDrawingsPreservingDirty('p',['d']);
    await new Promise(r=>setImmediate(r));
    assert.deepEqual(fetched,['full']);
    release({...local,drawings:[{...initial,title:'Older',rev:'r2'}]});
    await Promise.all([a,b]);
    assert.equal(row().title,'Latest');
    assert.equal(row().rev,'r3');
  } finally { projectsApi.loadProjectIfChanged=oldProject;projectsApi.loadReviewTrackerIfChanged=oldTracker;projectsApi.loadDrawings=oldRows; }
});

test('legacy removal clears that reviewer’s project assignments, defaults and sign-offs without touching another project',async()=>{
  const f=await fixture();
  try {
    const db=f.hub.db;
    db.prepare("INSERT INTO projects(id,name) VALUES('other','Other workspace')").run();
    db.prepare("INSERT INTO drawings(id,project_id,status,current_round) VALUES('other-d','other','Pending','A')").run();
    db.prepare("INSERT INTO drawing_assignees(drawing_id,reviewer_id) VALUES('other-d','engineer_a')").run();
    const add=db.prepare('INSERT OR REPLACE INTO review_tracker(project_id,drawing_id,reviewer_id,done) VALUES(?,?,?,1)');
    add.run(P,'dwg-001','engineer_a'); add.run(P,'dwg-001','engineer_b'); add.run('other','other-d','engineer_a');
    await f.request('projects/'+P+'/reviewers/engineer_a','DELETE');
    const updated=await f.request('projects/'+P);
    assert.ok(updated.conf.reviewers.every((person: {id:string})=>person.id!=='engineer_a'));
    assert.ok(updated.drawings.every((drawing: Drawing)=>!drawing.assignees.includes('engineer_a')));
    const tracker=await f.request('projects/'+P+'/review-tracker','GET');
    assert.equal(tracker['dwg-001']?.engineer_a,undefined);
    assert.equal(tracker['dwg-001'].engineer_b.done,1);
    const other=await f.request('projects/other');
    assert.ok(other.conf.reviewers.some((person: {id:string})=>person.id==='engineer_a'));
    assert.deepEqual(other.drawings[0].assignees,['engineer_a']);
    const otherTracker=await f.request('projects/other/review-tracker','GET');
    assert.equal(otherTracker['other-d'].engineer_a.done,1);
  } finally { await f.cleanup(); }
});

test('bulk status shows the same calendar review hint as a save',async()=>{
  const {useStore}=await client();
  useStore.setState({ projectNotice:null });
  const oldApply=projectsApi.applyBulkStatus;
  projectsApi.applyBulkStatus=async()=>({ drawings:[{...initial,status:'Reviewing',rev:'r2'}], calendarWarning:{ calendarUnavailable:false, missingYears:[2027] } });
  try {
    assert.equal(await useStore.getState().applyBulkChange('Moved 1 drawing(s) to Reviewing',[{id:'d',changes:{status:'Reviewing'}}]),1);
    const notice=useStore.getState().projectNotice;
    assert.equal(notice?.projectId,'p');
    assert.match(notice!.message,/2027/);
  } finally { projectsApi.applyBulkStatus=oldApply; }
});

test('bulk status without calendarWarning leaves the project notice alone',async()=>{
  const {useStore}=await client();
  useStore.setState({ projectNotice:null });
  const oldApply=projectsApi.applyBulkStatus;
  projectsApi.applyBulkStatus=async()=>({ drawings:[{...initial,status:'Reviewing',rev:'r2'}] });
  try {
    await useStore.getState().applyBulkChange('Moved 1 drawing(s) to Reviewing',[{id:'d',changes:{status:'Reviewing'}}]);
    assert.equal(useStore.getState().projectNotice,null);
  } finally { projectsApi.applyBulkStatus=oldApply; }
});
