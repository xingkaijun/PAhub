import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { createHub } from '../src/app.ts';
import { projectRoster } from '../src/project-membership.ts';
import { createKjxTestSigner, createKjxVerifier } from '../src/kjx-auth-client.ts';
import { readDrawing } from '../src/drawing-revision.ts';

async function fixture() {
  const dir = await mkdtemp(path.join(tmpdir(),'pahub-project-atomicity-'));
  const origin='https://pahub.kjxing.com';
  const env = { PORT:'0', PAHUB_DATA_DIR:dir, PAPC_DB_PATH:path.join(dir,'papc.db'), ADMIN_PASSWORD:'', API_TOKEN:'', PAHUB_BASIC_AUTH:'', AUTH_MODE:'kjx', ALLOW_CORS_ORIGIN:'', PAHUB_PUBLIC_ORIGIN:origin };
  const old = Object.fromEntries(Object.keys(env).map(k=>[k,process.env[k]]));
  Object.assign(process.env,env);
  const signer=createKjxTestSigner();
  const verifier=createKjxVerifier({jwksUrl:'http://kjx.test/jwks',issuer:'https://auth.kjxing.com',audience:'pahub',fetch:signer.fetch});
  const hub = await createHub({host:'127.0.0.1',verifier});
  const send = (method:string,route:string,value:unknown) =>
    fetch('http://127.0.0.1:'+hub.port+route,{
      method,headers:{'Content-Type':'application/json',Origin:origin,'X-Auth-Token':signer.signUser('pahub',{sub:'admin',username:'admin',name:'Admin',role:'admin'})},
      body:JSON.stringify(value),
    });
  const patch = (value:unknown,p='p')=>send('PATCH','/api/projects/'+p,value);
  const seed = async (p:string,ids:string[]) => {
    const r = await patch({updatedDrawings:ids.map(id=>({id,changes:{title:'original '+id,drawingNo:id}}))},p);
    assert.equal(r.status,200,await r.text());
  };
  const close = async () => { await hub.close(); for (const [k,v] of Object.entries(old)) v===undefined ? delete process.env[k] : process.env[k]=v; await rm(dir,{recursive:true,force:true}); };
  return {hub,patch,seed,send,close};
}

test('drawing deletion rejects a stale or missing revision until fresh confirmation',async () => {
  const f = await fixture();
  try {
    await f.seed('p',['a','b']);
    const old = readDrawing(f.hub.db,'p','a')!.rev;
    assert.equal((await f.patch({updatedDrawings:[{id:'a',baseRev:old,changes:{title:'saved by coworker'}}]})).status,200);
    for (const deletedDrawingRevisions of [undefined,{a:old}]) {
      const r = await f.patch({deletedDrawingIds:['a'],deletedDrawingRevisions,updatedDrawings:[{id:'b',changes:{title:'must not commit'}}]});
      assert.equal(r.status,409);
      assert.equal((await r.json() as any).code,'DELETE_CONFLICT');
      assert.equal(readDrawing(f.hub.db,'p','a')!.title,'saved by coworker');
      assert.equal(readDrawing(f.hub.db,'p','b')!.title,'original b');
    }
    const rev=readDrawing(f.hub.db,'p','a')!.rev;
    assert.equal((await f.patch({deletedDrawingIds:['a'],deletedDrawingRevisions:{a:rev}})).status,200);
    assert.equal(readDrawing(f.hub.db,'p','a'),null);
    assert.equal((await f.patch({deletedDrawingIds:['a'],deletedDrawingRevisions:{a:rev}})).status,200,'retry after successful delete is safe');
  } finally { await f.close(); }
});

test('failed multi-drawing edits restore authoritative PCF JSON, revision and suppress events',{timeout:15_000},async () => {
  const f = await fixture();
  const rt=f.hub.pcf.realtime, controller=new AbortController();
  const reader=rt.projectStream('p',controller.signal).body!.getReader();
  try {
    await reader.read();
    await f.seed('p',['a','b']);
    await reader.read(); await reader.read();
    const storage=f.hub.pcf.storage;
    for(const id of ['a','b']) storage.create('p',id,{clientId:'seed',clientName:'fixture',ip:''});
    const originalJSON=await readFile(storage.file('p','a'),'utf8');
    const sync=storage.syncProjectFields.bind(storage);
    storage.syncProjectFields=(p,d,...args)=>{
      if(d==='b') throw new Error('simulated transient filesystem failure');
      return sync(p,d,...args);
    };
    const result=await f.patch({updatedDrawings:['a','b'].map(id=>({id,changes:{title:'new '+id}}))});
    assert.equal(result.status,500);
    assert.equal(readDrawing(f.hub.db,'p','a')!.title,'original a');
    assert.equal(await readFile(storage.file('p','a'),'utf8'),originalJSON);
    assert.equal(storage.load('p','a').rev,1);
    assert.equal(storage.history('p','a').length,0);
    storage.syncProjectFields=sync;
    const saved=await f.patch({conf:{roundACycle:20},confBase:{roundACycle:10}});
    assert.equal(saved.status,200);
    assert.match(new TextDecoder().decode((await reader.read()).value),/event: project-config-changed/,
      'the rejected batch did not emit an earlier drawing event');
  } finally { controller.abort(); await f.close(); }
});

test('a failing online restore does not change any project; the valid archive commits',async () => {
  const f = await fixture();
  try {
    await f.seed('p',['original-p']); await f.seed('q',['original-q']);
    const restore=(projects:any[])=>f.send('POST','/api/admin/api/import',{projects});
    const projects: {project:{id:string;drawings:{id:string;title?:string;status?:string}[]}}[]=[
      {project:{id:'p',drawings:[{id:'new-p',title:'restored p'}]}},
      {project:{id:'q',drawings:[{id:'new-q',status:'Malformed status'}]}},
    ];
    const rejected=await restore(projects);
    assert.equal(rejected.status,400);
    for(const p of ['p','q']) {
      assert.equal(readDrawing(f.hub.db,p,'original-'+p)!.title,'original original-'+p);
      assert.equal(readDrawing(f.hub.db,p,'new-'+p),null);
    }
    projects[1].project.drawings[0].status='Pending';
    assert.equal((await restore(projects)).status,200);
    assert.equal(readDrawing(f.hub.db,'p','original-p'),null);
    assert.equal(readDrawing(f.hub.db,'p','new-p')!.title,'restored p');
    assert.ok(readDrawing(f.hub.db,'q','new-q'));
  } finally { await f.close(); }
});

test('roster replacement conflict keeps the first membership and signals config changes even without drawings',{timeout:15_000},async () => {
  const f=await fixture(), controller=new AbortController();
  const reader=f.hub.pcf.realtime.projectStream('p',controller.signal).body!.getReader();
  try {
    await reader.read();
    assert.equal((await f.patch({conf:{roundACycle:11}})).status,200);
    assert.match(new TextDecoder().decode((await reader.read()).value),/event: project-config-changed/);
    const initial=projectRoster(f.hub.db,'p');
    assert.equal((await f.patch({conf:{reviewers:[...initial,{id:'alice',name:'Alice'}]},confBase:{reviewers:initial}})).status,200);
    const stale=await f.patch({conf:{reviewers:[...initial,{id:'bob',name:'Bob'}]},confBase:{reviewers:initial}});
    assert.equal(stale.status,409);
    assert.equal((await stale.json() as any).confConflicts[0].key,'reviewers');
    assert.deepEqual(projectRoster(f.hub.db,'p').map(r=>r.id),['admin','alice']);
  } finally { controller.abort(); await f.close(); }
});

test('admin drawing PUT rolls back both PCF writes, extra SQL, audit and events; retry commits',
  {timeout:20_000},async () => {
  const f=await fixture(), controller=new AbortController();
  const {storage,realtime}=f.hub.pcf;
  const db=f.hub.db, p='p', d='a', url='/api/admin/api/tables/drawings/'+d;
  const changed: unknown[]=[];
  const unsubscribe=realtime.bus.subscribe(p+'/'+d, event=>{ if(event.type==='changed') changed.push(event.data); });
  let stream: ReadableStreamDefaultReader<Uint8Array> | undefined;
  try {
    await f.seed(p,[d]);
    await f.patch({updatedDrawings:[{id:d,changes:{status:'Waiting Reply'}}]});
    storage.create(p,d,{clientId:'seed',clientName:'fixture',ip:''});
    stream=realtime.projectStream(p,controller.signal).body!.getReader();
    await stream.read(); // initial presence frame
    const snapshot=async () => ({
      row:db.prepare('SELECT * FROM drawings WHERE project_id=? AND id=?').get(p,d),
      project:db.prepare('SELECT * FROM projects WHERE id=?').get(p),
      index:db.prepare('SELECT * FROM pcf_index WHERE project_id=? AND drawing_id=?').get(p,d),
      changes:db.prepare('SELECT * FROM pcf_changes WHERE project_id=? AND drawing_id=? ORDER BY rev').all(p,d),
      statusHistory:db.prepare('SELECT * FROM drawing_status_history WHERE drawing_id=? ORDER BY created_at,id').all(d),
      audit:db.prepare('SELECT * FROM audit_log ORDER BY id').all(),
      file:await readFile(storage.file(p,d),'utf8'),
      history:storage.history(p,d),
    });
    const before=await snapshot();
    assert.equal(before.row!.status,'Waiting Reply'); assert.equal(before.row!.current_round,'A');
    const put=(body:unknown)=>f.send('PUT',url,body);
    const edit={status:'Reviewing',title:'new lab title'};
    const sync=storage.syncProjectFields.bind(storage);
    let attemptedTitleSync=false;
    storage.syncProjectFields=(...args)=>{
      attemptedTitleSync=true;
      assert.equal(db.prepare('SELECT current_round FROM drawings WHERE id=?').get(d)?.current_round,'B');
      throw new Error('simulated transient failure in the second PCF write');
    };
    assert.equal((await put(edit)).status,500);
    assert.ok(attemptedTitleSync);
    storage.syncProjectFields=sync;
    assert.deepEqual(await snapshot(),before);

    // These run after writeDrawingLocked. The first rejects extra Admin SQL;
    // the second rejects only the Admin UPDATE audit, not PCF/status auditing.
    db.exec(`CREATE TRIGGER fail_admin_extra BEFORE UPDATE OF _deleted ON drawings
      WHEN NEW.id='a' BEGIN SELECT RAISE(ABORT,'simulated extra SQL failure'); END`);
    assert.equal((await put({...edit,_deleted:0})).status,500);
    assert.deepEqual(await snapshot(),before);
    db.exec('DROP TRIGGER fail_admin_extra');
    db.exec(`CREATE TRIGGER fail_admin_audit BEFORE INSERT ON audit_log
      WHEN NEW.table_name='drawings' AND NEW.action='UPDATE'
      BEGIN SELECT RAISE(ABORT,'simulated audit failure'); END`);
    assert.equal((await put(edit)).status,500);
    assert.deepEqual(await snapshot(),before);
    db.exec('DROP TRIGGER fail_admin_audit');
    assert.deepEqual(changed,[],'failures must not emit a PCF change');

    // After a synchronous marker, the first waiting frame must be the marker,
    // not an event queued earlier by any of these three failed writes.
    realtime.projectChanged(p,'marker',[]);
    const marker=new TextDecoder().decode((await stream.read()).value);
    assert.match(marker,/"drawingId":"marker"/,'failed writes must not emit project events');

    const success=await put(edit);
    assert.equal(success.status,200,await success.text());
    const after=await snapshot(), document=storage.load(p,d);
    assert.equal(after.row!.status,'Reviewing');
    assert.equal(after.row!.current_round,'B');
    assert.equal(after.row!.title,edit.title);
    assert.equal(document.data.project.currentRound,2);
    assert.equal(document.data.project.planTitle,edit.title);
    assert.equal(after.index!.rev,document.rev);
    assert.ok(after.audit.some(entry=>entry.action==='UPDATE' && entry.row_id===d));
    assert.equal(changed.length,2);
    assert.match(new TextDecoder().decode((await stream.read()).value),/"drawingId":"a"/);
  } finally { unsubscribe(); controller.abort(); await f.close(); }
});

test('admin drawing create and soft-delete do not commit when their audit write fails',async () => {
  const f=await fixture();
  try {
    await f.seed('p',['a']);
    const db=f.hub.db, table='/api/admin/api/tables/drawings';
    db.exec(`CREATE TRIGGER fail_drawings_console_audit BEFORE INSERT ON audit_log
      WHEN NEW.table_name='drawings' AND NEW.action IN ('INSERT','DELETE')
      BEGIN SELECT RAISE(ABORT,'simulated console audit failure'); END`);
    const create=()=>f.send('POST',table,{id:'b',project_id:'p',title:'new test drawing'});
    const remove=()=>f.send('DELETE',table+'/a',undefined);
    assert.equal((await create()).status,500);
    assert.equal(readDrawing(db,'p','b'),null);
    assert.equal((await remove()).status,500);
    assert.equal(db.prepare("SELECT _deleted FROM drawings WHERE id='a'").get()?._deleted,0);
    db.exec('DROP TRIGGER fail_drawings_console_audit');
    assert.equal((await create()).status,200);
    assert.ok(readDrawing(db,'p','b'));
    assert.equal((await remove()).status,200);
    assert.equal(db.prepare("SELECT _deleted FROM drawings WHERE id='a'").get()?._deleted,1);
  } finally { await f.close(); }
});
