import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { chromium } from '@playwright/test';
import { createHub } from '../dist/app.mjs';

const temp = await mkdtemp(path.join(tmpdir(),'pahub-pcf-tabs-'));
Object.assign(process.env,{PORT:'0',PAHUB_DATA_DIR:temp,PAPC_DB_PATH:path.join(temp,'test.db'),AUTH_MODE:'legacy',API_TOKEN:'',ADMIN_PASSWORD:'',PAHUB_BASIC_AUTH:''});
let browser, hub;
try {
  hub=await createHub({host:'127.0.0.1',middleware:(_req,res)=>res.end()});
  hub.db.exec(await readFile(new URL('./fixtures/seed-test-data.sql',import.meta.url),'utf8'));
  const origin='http://127.0.0.1:'+hub.port, pageURL=origin+'/pcf/proj-test-001/dwg-005', api=origin+'/api/pcf/proj-test-001/dwg-005/';
  const post=async(tail,body)=>{
    const response=await fetch(api+tail,{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify(body)});
    assert.equal(response.status,200);
    return response.json();
  };
  await post('create',{});
  const live=await (await fetch(api+'data')).json();
  const seeded=await post('ops',{clientId:'seed',baseRev:live.rev,ops:[
    {type:'comment.add',id:'comment-a',roundIdNew:'round-a'},
    {type:'comment.add',id:'comment-b',roundIdNew:'round-b'},
    {type:'settings.set',field:'autoSaveSeconds',value:0,baseRev:0},
  ]});
  assert.deepEqual(seeded.conflicts,[]);
  browser=await chromium.launch({channel:process.env.PAHUB_BROWSER_CHANNEL||'chromium'});
  const context=await browser.newContext(),editor=id=>'.editor[data-side="owner"][data-cid="'+id+'"]';
  const errors=[];
  const open=async()=>{
    const page=await context.newPage();
    page.on('pageerror',e=>errors.push(e.message));
    await page.goto(pageURL);
    await page.locator(editor('comment-a')).waitFor();
    return page;
  };
  const contents=async page=>page.evaluate(async()=>{
    const db=await hubDB();
    return new Promise((resolve,reject)=>{
      const query=db.transaction('documents').objectStore('documents').getAll();
      query.onsuccess=()=>resolve(query.result.flatMap(record=>record.local.comments.map(c=>c.rounds[0].owner.text).filter(Boolean)).sort());
      query.onerror=()=>reject(query.error);
    });
  });
  const a=await open(), b=await open();
  await Promise.all([a.evaluate(()=>hubRecovery),b.evaluate(()=>hubRecovery)]);
  await a.locator(editor('comment-a')).fill('Draft A');
  await a.evaluate(()=>hubPersistChain);
  assert.deepEqual(await contents(a),['Draft A']);

  // The original bug: an unconditional clean save erased the other draft.
  await b.locator('#save-btn').click();
  await b.evaluate(()=>hubPersistChain);
  assert.deepEqual(await contents(a),['Draft A']);

  // Drafts written by separate tabs coexist, and each can be recovered.
  await b.locator(editor('comment-b')).fill('Draft B');
  await b.evaluate(()=>hubPersistChain);
  assert.deepEqual(await contents(b),['Draft A','Draft B']);
  await a.close();await b.close();

  const opsPath = '/api/pcf/proj-test-001/dwg-005/ops';
  const last=()=>fetch(api+'data').then(r=>r.json());
  const restoreAndWait=async(page,priorRev)=>{
    const opsResponsePromise=page.waitForResponse(r=>new URL(r.url()).pathname===opsPath&&r.request().method()==='POST');
    await page.locator('#hub-offline-retry').click();
    const opsResponse=await opsResponsePromise;
    assert.equal(opsResponse.status(),200);
    const receipt=await opsResponse.json();
    assert.deepEqual(receipt.conflicts,[]);
    assert.ok(receipt.rev>priorRev,`expected committed revision > ${priorRev}, got ${receipt.rev}`);
    await page.waitForFunction(expectedRev=>!writeBusy&&hubQueue.length===0&&!hubBlocked&&!document.querySelector('#modal').open&&hubRev>=expectedRev&&document.querySelector('#save-state').textContent.includes('Saved to server · rev '+expectedRev),receipt.rev);
    await page.evaluate(()=>hubPersistChain);
    const server=await last();
    assert.ok(server.rev>=receipt.rev,`expected server revision >= ${receipt.rev}, got ${server.rev}`);
    return server;
  };
  const beforeRestoreRev=(await last()).rev;

  const restored=await open();
  await restored.getByText('You have 2 unsynced drafts',{exact:true}).waitFor();
  const afterFirst=await restoreAndWait(restored,beforeRestoreRev);
  assert.deepEqual(afterFirst.data.comments.map(c=>c.rounds[0].owner.text),['','Draft B']);
  assert.deepEqual(await contents(restored),['Draft A']);
  await restored.close();

  const other=await open();
  await other.getByText('You have 1 unsynced changes',{exact:true}).waitFor();
  const afterSecond=await restoreAndWait(other,afterFirst.rev);
  assert.deepEqual(afterSecond.data.comments.map(c=>c.rounds[0].owner.text),['Draft A','Draft B']);
  assert.deepEqual(await contents(other),[]);

  // The shipyard menu presents a distinct, collapsed internal-copy section.
  const builder=await post('exports',{}), complete=await post('exports',{mode:'complete'});
  await other.locator('#pahub-exchange').click();
  const modal=other.locator('#modal-body');
  const builderButton=modal.locator('.exchange-download[data-export-id="'+builder.exportId+'"]');
  const completeButton=modal.locator('.exchange-download[data-export-id="'+complete.exportId+'"]');
  await builderButton.waitFor();
  assert.equal(await builderButton.isVisible(),true);
  assert.equal(await builderButton.innerText(),'Download Builder file');
  assert.equal(await completeButton.isVisible(),false);
  await modal.getByText('Complete offline copies (internal only)',{exact:true}).click();
  assert.equal(await completeButton.isVisible(),true);
  assert.equal(await completeButton.innerText(),'Download internal copy');
  assert.match(await modal.locator('details').innerText(),/Do not send them to the shipyard/);
  assert.deepEqual(errors,[]);
  console.log('PCF draft isolation/recovery and internal-copy separation PASS');
} finally {
  await browser?.close();
  await hub?.close();
  await rm(temp,{recursive:true,force:true});
}
