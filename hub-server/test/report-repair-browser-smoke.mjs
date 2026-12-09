// Real Chromium and synthetic SQLite. Run after npm run hub:build.
import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { chromium } from '@playwright/test';
import { createHub } from '../dist/app.mjs';

const dir = await mkdtemp(path.join(tmpdir(), 'pahub-report-regression-'));
Object.assign(process.env, { PORT: '0', PAHUB_DATA_DIR: dir, PAPC_DB_PATH: path.join(dir, 'papc.db'), API_TOKEN: '', ADMIN_PASSWORD: '' });
let hub, browser;
try {
  hub = await createHub({ host: '127.0.0.1' });
  hub.db.exec(await readFile(new URL('./fixtures/seed-test-data.sql', import.meta.url), 'utf8'));
  hub.db.prepare("UPDATE drawings SET status='Approved', current_round='C', manual_comments_count=17 WHERE id='dwg-001'").run();
  const insert = hub.db.prepare('INSERT INTO drawing_status_history(id,drawing_id,content,created_at) VALUES(?,?,?,?)');
  insert.run('report-feb-dispatch', 'dwg-001', 'Status: Reviewing -> Waiting Reply', '2026-02-10T12:00:00.000Z');
  insert.run('report-mar-approval', 'dwg-001', 'Status: Reviewing -> Approved | Round: B -> C', '2026-03-10T12:00:00.000Z');
  browser = await chromium.launch({ headless: true, channel: process.env.PAHUB_BROWSER_CHANNEL || 'chromium' });
  const page = await browser.newPage({ viewport: { width: 1440, height: 1000 }, timezoneId: 'America/Los_Angeles' });
  const errors = [];
  page.on('pageerror', error => errors.push(error.message));
  await page.goto('http://127.0.0.1:' + hub.port + '/');
  await page.getByRole('button', { name: /PG-VLEC-H2684/ }).first().click();
  await page.getByRole('button', { name: 'Log', exact: true }).click();
  await page.getByRole('button', { name: 'Server', exact: true }).click();
  await page.getByLabel('From', { exact: true }).fill('');
  await page.getByRole('alert').filter({ hasText: 'Enter valid From and To dates' }).waitFor();
  assert.equal(await page.getByRole('button', { name: 'Export PDF', exact: true }).isEnabled(), false);
  await page.getByLabel('From', { exact: true }).fill('2026-02-10');
  await page.getByLabel('To', { exact: true }).fill('2026-02-10');
  await page.getByRole('button', { name: 'Transmittal Table', exact: true }).click();
  const historical = page.getByRole('region', { name: 'Transmittal Record Table' }).getByRole('row').filter({ hasText: 'DW-A-001' });
  await historical.waitFor();
  assert.match(await historical.innerText(), /Unknown.*Unknown.*Unknown.*Waiting/is);
  assert.doesNotMatch(await historical.innerText(), /✓ Approved/i);
  assert.deepEqual(errors, []);
  console.log('Chromium: cleared server date safely and February transmittal stays Waiting with unknown missing history despite later Approved.');
} finally {
  await browser?.close();
  await hub?.close();
  assert.ok(path.basename(dir).startsWith('pahub-report-regression-'));
  await rm(dir, { recursive: true, force: true });
}
