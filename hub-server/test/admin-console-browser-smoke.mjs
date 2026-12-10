import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { chromium, expect } from '@playwright/test';
import { createHub } from '../dist/app.mjs';

const dir = await mkdtemp(path.join(tmpdir(), 'pahub-admin-console-'));
const password = randomBytes(24).toString('hex');
Object.assign(process.env, { PORT: '0', AUTH_MODE: 'legacy', PAHUB_DATA_DIR: dir, PAPC_DB_PATH: path.join(dir, 'papc.db'), PAPC_DIST_DIR: path.resolve('dist'), API_TOKEN: '', ADMIN_PASSWORD: password, PAHUB_BASIC_AUTH: '' });
let hub, browser;
try {
  hub = await createHub({ host: '127.0.0.1' });
  hub.db.exec(await readFile('hub-server/test/fixtures/seed-test-data.sql', 'utf8'));
  const origin = 'http://127.0.0.1:' + hub.port;
  browser = await chromium.launch({ headless: true, channel: process.env.PAHUB_BROWSER_CHANNEL || 'chromium' });
  const page = await browser.newPage();
  const errors = [];
  page.on('pageerror', error => errors.push(error.message));
  await page.goto(origin + '/api/admin');
  await page.getByPlaceholder('Enter ADMIN_PASSWORD').fill(password);
  await page.getByRole('button', { name: 'Sign In', exact: true }).click();
  await expect(page.locator('#login-overlay')).toBeHidden();
  const downloaded = page.waitForEvent('download');
  await page.getByRole('button', {name:/Export Database/}).click();
  const download = await downloaded;
  assert.match(download.suggestedFilename(), /^papc_db_export_.*\.json$/);
  const backup = JSON.parse(await readFile(await download.path(), 'utf8'));
  assert.equal(backup.projects[0].project.drawings.length, 6);
  await page.locator('#nav-review_tracker').click();
  await expect(page.locator('#readOnlyTable')).toBeVisible();
  await expect(page.locator('#content tbody tr').first()).toBeVisible();
  await expect(page.locator('#content').getByRole('button', { name: /Edit|Delete/ })).toHaveCount(0);
  await page.locator('#nav-reviewers').click();
  await expect(page.locator('#content').getByRole('button', { name: 'Edit', exact: true }).first()).toBeVisible();
  await page.getByRole('button', { name: 'Sign Out', exact: true }).click();
  await expect(page.locator('#login-overlay')).toBeVisible();
  assert.equal((await (await page.request.get(origin + '/api/session')).json()).admin, false);
  assert.deepEqual(errors, []);
} finally {
  await browser?.close();
  await hub?.close();
  await rm(dir, { recursive: true, force: true });
}
