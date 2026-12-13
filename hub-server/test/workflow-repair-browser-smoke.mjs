import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { chromium, expect } from '@playwright/test';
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
  // Non-localhost HTTP origins expose getRandomValues, but not randomUUID.
  await page.addInitScript(() => Object.defineProperty(window.crypto, 'randomUUID', { value: undefined }));
  page.setDefaultTimeout(10000);
  page.on('dialog',dialog=>dialog.accept());
  await page.goto('http://127.0.0.1:'+hub.port+'/?project='+P);
  await page.getByRole('checkbox',{name:'Select DW-A-001',exact:true}).check();
  const other = page.getByRole('checkbox', {name:'Select DW-B-002', exact:true});
  await other.check();
  const search = page.getByPlaceholder('Search ID, drawing no., title, reviewer...');
  await search.fill('DW-A-001');
  await expect(other).toHaveCount(0);
  const printSheet = page.locator('.paPrintSheet');
  await expect(printSheet).toHaveCount(0);
  await page.evaluate(() => window.dispatchEvent(new Event('beforeprint')));
  await expect(printSheet.locator('tbody tr')).toHaveCount(1);
  await expect(printSheet).toContainText('DW-A-001');
  await page.evaluate(() => window.dispatchEvent(new Event('afterprint')));
  await expect(printSheet).toHaveCount(0);
  const applied = page.waitForResponse(r=>r.url().endsWith('/bulk-status') && r.status()===200);
  await page.getByRole('button',{name:'Set Waiting',exact:true}).click();
  await applied;
  assert.equal(read().status,'Waiting Reply');
  await search.fill('');
  await expect(other).toBeChecked();
  await expect(page.getByRole('checkbox',{name:'Select DW-A-001',exact:true})).not.toBeChecked();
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
