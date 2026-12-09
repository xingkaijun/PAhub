import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { chromium } from '@playwright/test';
import { createHub } from '../dist/app.mjs';

const temp = await mkdtemp(path.join(tmpdir(), 'pahub-workflow-browser-'));
const P = 'proj-test-001';
let hub, browser;
try {
  Object.assign(process.env, { PORT:'0', AUTH_MODE:'legacy', PAHUB_DATA_DIR:temp, PAPC_DB_PATH:path.join(temp,'papc.db'),
    API_TOKEN:'', ADMIN_PASSWORD:'', PAHUB_BASIC_AUTH:'' });
  delete process.env.PCF_GRANT_SECRET;
  hub = await createHub({host:'127.0.0.1'});
  hub.db.exec(await readFile('hub-server/test/fixtures/seed-test-data.sql','utf8'));
  hub.db.prepare("UPDATE drawings SET review_deadline=? WHERE id='dwg-001'").run('2027-01-18T16:00:00.000Z');
  const read = () => hub.db.prepare("SELECT status,current_round,review_deadline FROM drawings WHERE id='dwg-001'").get();
  const initial = read();
  browser = await chromium.launch({ headless:true, channel:process.env.PAHUB_BROWSER_CHANNEL || 'chromium' });
  const page = await browser.newPage();
  page.setDefaultTimeout(10000);
  page.on('dialog',dialog=>dialog.accept());
  await page.goto('http://127.0.0.1:'+hub.port+'/?project='+P);
  await page.getByRole('checkbox',{name:'Select DW-A-001',exact:true}).check();
  const applied = page.waitForResponse(r=>r.url().endsWith('/bulk-status') && r.status()===200);
  await page.getByRole('button',{name:'Set Waiting',exact:true}).click();
  await applied;
  assert.equal(read().status,'Waiting Reply');
  const undone = page.waitForResponse(r=>r.url().endsWith('/bulk-status/undo') && r.status()===200);
  await page.getByRole('button',{name:'Undo',exact:true}).click();
  await undone;
  assert.deepEqual(read(),initial);
  console.log('Inventory → Set Waiting → Undo restores the exact status, round and deadline in SQLite.');
} finally {
  await browser?.close();
  await hub?.close();
  await rm(temp,{recursive:true,force:true});
}
