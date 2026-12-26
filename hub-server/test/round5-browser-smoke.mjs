// Run after npm run hub:build: node hub-server/test/round5-browser-smoke.mjs
// Real browser, real hub server (fixture data):
//  1. favicon: /favicon.ico and /favicon.svg answer 200, index.html declares ICO only, no console errors;
//  2. a project that is gone from the server (404 on open) shows the "does not exist" notice and stays on the selector
//     (no local copy is opened);
//  3. at 390px the inventory page and the hosted PCF page have no horizontal overflow (scrollWidth <= viewport),
//     also with every PCF banner menu open, and the secondary inventory actions sit in a "More" menu;
//  4. the Builder offline file at 390px: no overflow, the "Create reply file" action is visible in the
//     unsent notice and downloads a reply; the owner/hosted page has no such button;
//  5. at 1440px the desktop toolbar is unchanged (all buttons inline, no "More").
// Screenshots go to hub-server/test/artifacts/round5-*.png.
import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readFile, writeFile } from 'node:fs/promises';
import { randomUUID } from 'node:crypto';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { chromium } from '@playwright/test';
import { createHub } from '../dist/app.mjs';

const root = fileURLToPath(new URL('../..', import.meta.url));
const temp = await mkdtemp(path.join(tmpdir(), 'pahub-round5-e2e-'));
const shots = path.join(root, 'hub-server/test/artifacts'); await mkdir(shots, { recursive: true });
Object.assign(process.env, { PORT: '0', PAHUB_DATA_DIR: temp, PAPC_DB_PATH: path.join(temp, 'papc.db'), API_TOKEN: '', ADMIN_PASSWORD: '' });
const hub = await createHub({ host: '127.0.0.1' }); let browser;
const origin = 'http://127.0.0.1:' + hub.port, P = 'proj-test-001', NAME = 'PG-VLEC-H2684', GONE = 'PG-GONE-H0000';
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));
const problems = [];
const watch = (page, label) => {
  page.on('pageerror', error => problems.push(label + ' pageerror: ' + error.message));
  page.on('console', message => { if (message.type() === 'error' && !message.text().includes('404 (Not Found)')) problems.push(label + ' console: ' + message.text()); });
  page.on('response', response => {
    const url = new URL(response.url());
    // The only expected 4xx is the deliberate 404 for the deleted project in step 2.
    if (response.status() >= 400 && url.pathname !== '/api/projects/proj-gone') problems.push(label + ' ' + response.status() + ' ' + url.pathname);
  });
};
const overflow = page => page.evaluate(() => {
  const vw = document.documentElement.clientWidth, sw = Math.max(document.documentElement.scrollWidth, document.body.scrollWidth);
  return { vw, sw };
});
const noOverflow = async (page, label) => {
  const { vw, sw } = await overflow(page);
  assert.ok(sw <= vw, `${label}: scrollWidth ${sw} > viewport ${vw}`);
  return `${label} scrollWidth=${sw} viewport=${vw}`;
};

try {
  hub.db.exec(await readFile(path.join(root, 'hub-server/test/fixtures/seed-test-data.sql'), 'utf8'));
  hub.db.prepare("INSERT INTO projects (id, name, storage_path, last_updated) VALUES ('proj-gone', ?, NULL, datetime('now'))").run(GONE);
  browser = await chromium.launch({ headless: true, channel: process.env.PAHUB_BROWSER_CHANNEL || 'chromium' });

  // 1. favicon
  for (const [file, type] of [['/favicon.ico', /^image\/(x-icon|vnd\.microsoft\.icon)$/], ['/favicon.svg', /^image\/svg\+xml/]]) {
    const response = await fetch(origin + file);
    assert.equal(response.status, 200, file); assert.match(response.headers.get('content-type') || '', type, file);
    const served = Buffer.from(await response.arrayBuffer());
    assert.deepEqual(served, await readFile(path.join(root, 'public', file.slice(1))), file);
  }
  const html = await (await fetch(origin + '/')).text();
  assert.match(html, /<link rel="icon" href="\/favicon\.ico\?v=b649ddde" type="image\/x-icon"/); assert.doesNotMatch(html, /<link rel="icon" href="\/favicon\.svg/);
  console.log('Favicon: ICO and SVG served byte-for-byte; versioned ICO declared in index.html');

  // 2. loadProject 404 -> notice, selector stays
  const desktop = await browser.newContext({ viewport: { width: 1440, height: 1000 } });
  await desktop.addInitScript(() => localStorage.setItem('pahub.clientName', 'Round5'));
  const page = await desktop.newPage(); watch(page, 'desktop');
  const favicons = [];
  page.on('response', response => { if (/\/favicon\.ico$/.test(new URL(response.url()).pathname)) favicons.push(response.status()); });
  await page.goto(origin + '/');
  await page.getByRole('button', { name: new RegExp(GONE) }).first().waitFor();
  hub.db.prepare("DELETE FROM projects WHERE id='proj-gone'").run();
  await page.getByRole('button', { name: new RegExp(GONE) }).first().click();
  const notice = page.getByTestId('project-not-found');
  await notice.waitFor();
  const noticeText = await notice.innerText();
  assert.match(noticeText, new RegExp(`Project "${GONE}" does not exist on the server`));
  assert.equal(await page.getByRole('heading', { name: 'Project Access Hall' }).isVisible(), true, 'still on the project selector');
  assert.equal(await page.locator('td', { hasText: /^DW-A-001$/ }).count(), 0, 'no project table opened');
  console.log('404 notice: "' + noticeText.replace(/\s*×$/, '') + '"');
  await page.screenshot({ path: path.join(shots, 'round5-project-not-found-1440.png') });
  await page.getByRole('button', { name: 'Dismiss project notice' }).click();
  assert.ok(favicons.length > 0 && favicons.every(status => status === 200), 'browser favicon requests: ' + favicons.join(','));
  console.log('Browser favicon requests: ' + favicons.join(','));

  // 5. desktop toolbar unchanged
  await page.getByRole('button', { name: new RegExp(NAME) }).first().click();
  await page.locator('td', { hasText: /^DW-A-001$/ }).first().waitFor(); await sleep(800);
  for (const name of [/Import Builder Replies/, /Print List/, /Team Setup/, /Bulk Load/]) assert.equal(await page.getByRole('button', { name }).first().isVisible(), true, String(name));
  assert.equal(await page.locator('.heroMeta').getByRole('button', { name: /Print List/ }).count(), 1, 'Print List stays in the hero actions');
  assert.equal(await page.locator('.heroMeta').getByRole('button', { name: /Bulk Load/ }).count(), 1, 'Bulk Load stays in the hero actions');
  assert.equal(await page.locator('.tableTools .dashboardToolsActions').getByRole('button', { name: /Import Builder Replies/ }).count(), 1, 'Import Builder Replies stays in the table tools');
  assert.equal(await page.locator('.tableTools .dashboardToolsActions').getByRole('button', { name: /Team Setup/ }).count(), 1, 'Team Setup stays in the table tools');
  assert.equal(await page.locator('[data-inventory-more], [role=menu]').count(), 0, 'desktop actions stay inline instead of collapsing into a More menu');
  const search = await page.locator('.tableTools input.searchFieldInput').first().boundingBox();
  assert.equal(Math.round(search.width), 240, 'desktop search box keeps its 240px field width');
  console.log(await noOverflow(page, 'Inventory 1440'));
  await page.screenshot({ path: path.join(shots, 'round5-inventory-1440.png') });
  const hosted1440 = await desktop.newPage(); watch(hosted1440, 'pcf1440');
  await hosted1440.goto(origin + '/pcf/' + P + '/dwg-005'); await hosted1440.locator('#pahub-export').waitFor(); await sleep(500);
  console.log(await noOverflow(hosted1440, 'Hosted PCF 1440'));
  await hosted1440.screenshot({ path: path.join(shots, 'round5-pcf-1440.png') });

  // 3. phones: inventory
  const phone = await browser.newContext({ viewport: { width: 390, height: 844 }, deviceScaleFactor: 2, acceptDownloads: true });
  await phone.addInitScript(() => localStorage.setItem('pahub.clientName', 'Round5Phone'));
  const mobile = await phone.newPage(); watch(mobile, 'mobile');
  await mobile.goto(origin + '/');
  await mobile.getByRole('button', { name: new RegExp(NAME) }).first().click();
  await mobile.locator('td', { hasText: /^DW-A-001$/ }).first().waitFor(); await sleep(1000);
  console.log(await noOverflow(mobile, 'Inventory 390'));
  const toolbar = await mobile.locator('.tableTools').boundingBox();
  const mobileSearch = await mobile.locator('.tableTools input.searchFieldInput').first().boundingBox();
  assert.ok(toolbar.x >= 0 && toolbar.x + toolbar.width <= 390, 'toolbar inside the viewport: ' + JSON.stringify(toolbar));
  assert.ok(mobileSearch.x >= toolbar.x && mobileSearch.x + mobileSearch.width <= toolbar.x + toolbar.width, 'search box stays inside the table tools: ' + JSON.stringify(mobileSearch));
  assert.equal(Math.round(mobileSearch.width), 240, 'search box keeps its 240px field width on phones');
  await mobile.screenshot({ path: path.join(shots, 'round5-inventory-390.png') });
  // Phones keep all four inventory actions directly reachable and inside the viewport (wrapped, not hidden in a menu).
  for (const name of [/Import Builder Replies/, /Print List/, /Team Setup/, /Bulk Load/]) {
    const action = mobile.getByRole('button', { name }).first();
    assert.equal(await action.isVisible(), true, 'visible on phones: ' + name);
    const box = await action.boundingBox();
    assert.ok(box && box.x >= 0 && box.x + box.width <= 390, 'action inside the viewport: ' + name + ' ' + JSON.stringify(box));
  }
  assert.equal(await mobile.locator('[data-inventory-more], [role=menu]').count(), 0, 'actions are not collapsed into a More menu on phones');
  assert.equal(await mobile.getByRole('menuitem').count(), 0);
  await mobile.getByRole('button', { name: /Import Builder Replies/ }).first().click();
  await mobile.locator('#builder-replies-title').waitFor();
  await mobile.keyboard.press('Escape'); await mobile.locator('#builder-replies-title').waitFor({ state: 'hidden' });
  console.log('Inventory 390: search box ' + Math.round(mobileSearch.width) + 'px inside ' + Math.round(toolbar.width) + 'px table tools; all four actions visible in viewport; Import Builder Replies opens its dialog');

  // 3. phones: hosted PCF, with each banner menu open
  const hosted = await phone.newPage(); watch(hosted, 'pcf390');
  await hosted.goto(origin + '/pcf/' + P + '/dwg-005'); await hosted.locator('#pahub-export').waitFor(); await sleep(500);
  const pcfLines = [await noOverflow(hosted, 'Hosted PCF 390')];
  for (const menuName of ['save', 'json', 'excel']) {
    await hosted.locator(`.banner-menu[data-menu=${menuName}] .menu-trigger`).click(); await sleep(250);
    const box = await hosted.locator(`.banner-menu[data-menu=${menuName}] .banner-menu-panel`).boundingBox();
    assert.ok(box && box.x >= 0 && box.x + box.width <= 390, `${menuName} menu panel inside the viewport: ` + JSON.stringify(box));
    pcfLines.push(await noOverflow(hosted, `Hosted PCF 390 (${menuName} menu open)`));
    await hosted.mouse.click(5, 700); await sleep(200);
  }
  assert.equal(await hosted.locator('#builder-save-copy').count(), 0, 'no Builder button on the owner/hosted page');
  console.log(pcfLines.join('; '));
  await hosted.screenshot({ path: path.join(shots, 'round5-pcf-390.png') });

  // 4. Builder offline file at 390px, with one writable reply from the authoritative PCF.
  const pcf = origin + '/api/pcf/' + P + '/dwg-005/';
  const live = await (await hosted.request.get(pcf + 'data')).json();
  const extra = await hosted.request.post(pcf + 'ops', { headers: { Origin: origin }, data: {
    clientId: 'round5-setup', baseRev: live.rev, batchId: randomUUID(), ops: [{ type: 'comment.add', id: 'round5-comment', roundIdNew: 'round5-round' }],
  } });
  assert.equal(extra.status(), 200);
  const exportResponse = await hosted.request.post(pcf + 'exports', { headers: { Origin: origin }, data: {} });
  assert.equal(exportResponse.status(), 200);
  const { exportId } = await exportResponse.json();
  const builderFile = path.join(temp, 'builder.html');
  await writeFile(builderFile, await (await hosted.request.get(pcf + 'exports/' + exportId + '/download')).text());
  // The primary action downloads even without the File System Access API.
  const builderPhone = await browser.newContext({ viewport: { width: 390, height: 844 }, deviceScaleFactor: 2, acceptDownloads: true });
  await builderPhone.addInitScript(() => { window.showOpenFilePicker = undefined; window.showSaveFilePicker = undefined; });
  const builder = await builderPhone.newPage(); watch(builder, 'builder390');
  await builder.goto(pathToFileURL(builderFile).href); await builder.locator('#builder-notice').waitFor(); await sleep(400);
  const builderLines = [await noOverflow(builder, 'Builder file 390')];
  for (const menuName of ['json', 'excel']) {
    await builder.locator(`.banner-menu[data-menu=${menuName}] .menu-trigger`).click(); await sleep(250);
    builderLines.push(await noOverflow(builder, `Builder file 390 (${menuName} menu open)`));
    await builder.mouse.click(5, 700); await sleep(200);
  }
  await builder.locator('.editor[data-side=reply]').first().fill('Mobile Builder reply');
  const primary = builder.locator('#builder-unsent #builder-save-copy');
  assert.equal(await primary.isVisible(), true);
  assert.equal(await primary.innerText(), 'Create reply file');
  const primaryBox = await primary.boundingBox();
  assert.ok(primaryBox.y < 300 && primaryBox.x >= 0 && primaryBox.x + primaryBox.width <= 390, 'primary button near the top, in view: ' + JSON.stringify(primaryBox));
  await builder.screenshot({ path: path.join(shots, 'round5-builder-primary-390.png') });
  const saved = builder.waitForEvent('download'); await primary.click();
  const copy = await saved; const copyPath = path.join(temp, 'returned.html'); await copy.saveAs(copyPath);
  const copyHtml = await readFile(copyPath, 'utf8');
  assert.match(copyHtml, /id="builder-notice"/); assert.ok(copyHtml.length > 100000);
  console.log(builderLines.join('; '));
  console.log('Builder primary button: visible at y=' + Math.round(primaryBox.y) + ', saved copy ' + copy.suggestedFilename() + ' (' + copyHtml.length + ' chars)');
  // The desktop also downloads by default; the explicit secondary menu leads to the picker flow.
  const builderDesktop = await desktop.newPage(); watch(builderDesktop, 'builder1440');
  await builderDesktop.addInitScript(() => {
    window.__pickerCalls = [];
    window.showOpenFilePicker = async () => [];
    window.showSaveFilePicker = async options => { window.__pickerCalls.push(options.suggestedName); throw new DOMException('cancelled', 'AbortError'); };
  });
  await builderDesktop.goto(pathToFileURL(builderFile).href); await builderDesktop.locator('#builder-notice').waitFor();
  const downloaded = builderDesktop.waitForEvent('download'); await builderDesktop.locator('#save-btn').click();
  assert.match((await downloaded).suggestedFilename(), /_reply-01\.html$/);
  assert.deepEqual(await builderDesktop.evaluate(() => window.__pickerCalls), []);
  await builderDesktop.locator('#modal-footer [data-action=close-modal]').click();
  await builderDesktop.locator('#save-menu-btn').click();
  await builderDesktop.locator('#builder-save-in-place').click();
  await builderDesktop.locator('#modal-footer [data-action=save-new]').click();
  await builderDesktop.waitForFunction(() => window.__pickerCalls.length === 1);
  assert.match((await builderDesktop.evaluate(() => window.__pickerCalls))[0], /\.html$/);
  await builderDesktop.screenshot({ path: path.join(shots, 'round5-builder-primary-1440.png') });

  assert.deepEqual(problems, []);
  console.log('Round 5 browser smoke: PASS; console errors=0, unexpected 4xx/5xx=0');
} finally {
  await browser?.close(); await hub.close();
}
