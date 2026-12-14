// Global technical-comment search: KJX top-bar button, Ctrl+K, current vs. all accessible projects, PCF deep links.
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { randomUUID } from 'node:crypto';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { chromium } from '@playwright/test';
import { createHub } from '../dist/app.mjs';
import { createKjxTestSigner, createKjxVerifier } from '../src/kjx-auth-client.ts';
import { blankContent } from '../src/pcf-model.ts';

const keys = ['PORT', 'PAHUB_DATA_DIR', 'PAPC_DB_PATH', 'AUTH_MODE', 'API_TOKEN', 'ADMIN_PASSWORD', 'PAHUB_BASIC_AUTH', 'PCF_GRANT_SECRET'];
const prior = Object.fromEntries(keys.map(key => [key, process.env[key]]));
const dir = await mkdtemp(path.join(tmpdir(), 'pahub-global-search-browser-'));
Object.assign(process.env, { PORT: '0', PAHUB_DATA_DIR: dir, PAPC_DB_PATH: path.join(dir, 'papc.db'), AUTH_MODE: 'kjx', API_TOKEN: '', ADMIN_PASSWORD: '', PAHUB_BASIC_AUTH: '' });
delete process.env.PCF_GRANT_SECRET;
const content = text => ({ ...blankContent(), text, html: text, images: [] });
const documentData = texts => ({
  schemaVersion: '1.0', appVersion: '2.6', documentId: randomUUID(), updatedAt: new Date().toISOString(),
  project: { name: 'Search smoke', planNo: 'S-001', planTitle: 'Search drawing', currentRound: 1, revision: 'A', approval: 'Under review' },
  comments: texts.map((text, i) => ({ id: randomUUID(), number: i + 1, page: '', tags: [], status: 'open', createdAt: '2026-01-01T00:00:00.000Z', updatedAt: '2026-01-02T00:00:00.000Z',
    rounds: [{ id: randomUUID(), number: 1, initiator: 'Reviewer Wang', responder: '', owner: content(text), reply: content(''), createdAt: '2026-01-01T00:00:00.000Z', updatedAt: '2026-01-02T00:00:00.000Z' }] })),
  nextCommentNumber: texts.length + 1, deleted: [], circulation: [], approvalHistory: [], settings: { fontSize: 15, autoSaveSeconds: 60 }, roundRegister: [],
  hub: { rev: 1, entities: {}, tombstones: [], lastChange: { clientId: 'fixture', clientName: 'fixture', ip: '127.0.0.1', ops: [] } },
});
let hub, browser;
try {
  const signer = createKjxTestSigner();
  hub = await createHub({ host: '127.0.0.1', verifier: createKjxVerifier({ jwksUrl: 'http://kjx.test', issuer: 'https://auth.kjxing.com', audience: 'pahub', fetch: signer.fetch }) });
  const P = 'proj-test-001', B = 'search-bravo', C = 'search-secret', origin = 'http://127.0.0.1:' + hub.port;
  hub.router.options.identity.publicOrigin = origin;
  const db = hub.db, storage = hub.pcf.storage;
  db.exec(await readFile('hub-server/test/fixtures/seed-test-data.sql', 'utf8'));
  db.prepare('INSERT INTO projects(id,name) VALUES(?,?)').run(B, 'Bravo Vessel');
  db.prepare('INSERT INTO projects(id,name) VALUES(?,?)').run(C, 'Secret Vessel');
  const drawing = async (p, id, no, texts) => {
    db.prepare('INSERT OR IGNORE INTO drawings(id,project_id,drawing_no,title,discipline,status,current_round) VALUES (?,?,?,?,?,?,?)').run(id, p, no, 'Title ' + no, 'Hull', 'Under Review', 'A');
    const file = storage.file(p, id); await mkdir(path.dirname(file), { recursive: true }); await writeFile(file, JSON.stringify(documentData(texts))); storage.load(p, id);
  };
  await drawing(P, 'search-a1', 'SRCH-A-100', ['Ballast pump foundation bolts need checking', 'Hatch cover drainage']);
  await drawing(B, 'search-b1', 'SRCH-B-200', ['Ballast pump capacity calculation missing']);
  await drawing(C, 'search-c1', 'SRCH-C-300', ['Ballast pump note hidden from the reviewer']);
  for (const p of [P, B]) db.prepare('INSERT OR IGNORE INTO project_team_reviewers VALUES(?,?)').run(p, 'reviewer');

  browser = await chromium.launch({
    headless: true,
    ...(process.env.PAHUB_CHROMIUM_PATH
      ? { executablePath: process.env.PAHUB_CHROMIUM_PATH, args: ['--no-sandbox', '--disable-crash-reporter', '--disable-crashpad-for-testing'] }
      : { channel: process.env.PAHUB_BROWSER_CHANNEL || 'chromium' }),
  });
  const context = await browser.newContext({ viewport: { width: 1440, height: 900 }, extraHTTPHeaders: { 'X-Auth-Token': signer.signUser('pahub', { sub: 'reviewer', username: 'reviewer', name: 'Search Reviewer', role: 'reviewer' }) } });
  const page = await context.newPage(), errors = [];
  page.setDefaultTimeout(10000);
  page.on('pageerror', error => errors.push(error.message));
  await page.goto(origin + '/?project=' + P);
  await page.locator('[data-drawing-list-root]').waitFor();

  // The project is the leading action; search remains reachable without a text label.
  const toolbar = page.locator('.paTopbarRight');
  const project = toolbar.getByRole('button', { name: /Switch project: PG-VLEC-H2684/ });
  const search = toolbar.getByRole('button', { name: 'Search technical comments' });
  const account = toolbar.getByRole('button', { name: /^Account: Search Reviewer · reviewer$/ });
  const menu = page.getByRole('menu', { name: 'Account actions' });
  const narrowWidths = [1920, 1440, 1024, 950, 768, 550, 390, 340, 320];
  await mkdir('hub-server/test/artifacts', { recursive: true });
  await page.evaluate(() => document.fonts.ready.then(() => undefined));
  for (const width of narrowWidths) {
    await page.setViewportSize({ width, height: 900 });
    assert.equal(await search.innerText(), '');
    const [p, s, a, bar] = await Promise.all([project.boundingBox(), search.boundingBox(), account.boundingBox(), page.locator('header.topbar').boundingBox()]);
    assert.ok(p && s && a && bar, `missing toolbar control at ${width}px`);
    assert.ok(p.x + p.width <= s.x && s.x + s.width <= a.x && a.x + a.width <= bar.x + bar.width,
      `toolbar overflows or overlaps at ${width}px: ${JSON.stringify({ p, s, a, bar })}`);
    await account.click();
    await menu.waitFor();
    const m = await menu.boundingBox();
    assert.ok(m && m.x >= 0 && m.x + m.width <= width, `account menu overflows at ${width}px`);
    if (width === 1440) {
      await menu.screenshot({ path: 'hub-server/test/artifacts/pahub-account-menu.png' });
    }
    await page.keyboard.press('Escape');
    await menu.waitFor({ state: 'hidden' });
    assert.ok(await account.evaluate(el => document.activeElement === el));
    if (width <= 550) {
      const brand = await page.locator('.topbarBrand').boundingBox();
      assert.ok(brand && p.y < brand.y + brand.height && p.y + p.height > brand.y, `mobile toolbar wraps below the logo at ${width}px`);
    }
    if (width === 1440 || width === 390) {
      await account.evaluate(el => el.blur());
      await page.locator('header.topbar').screenshot({ path: `hub-server/test/artifacts/pahub-topbar-${width}.png` });
    }
  }
  await page.setViewportSize({ width: 1440, height: 900 });
  await account.focus();
  await page.keyboard.press('ArrowDown');
  const changePassword = menu.getByRole('menuitem', { name: 'Change password' });
  const myApps = menu.getByRole('menuitem', { name: 'My apps' });
  const signOut = menu.getByRole('menuitem', { name: 'Sign out' });
  assert.ok(await changePassword.evaluate(el => document.activeElement === el));
  await page.keyboard.press('ArrowDown');
  assert.ok(await myApps.evaluate(el => document.activeElement === el));
  await page.keyboard.press('End');
  assert.ok(await signOut.evaluate(el => document.activeElement === el));
  assert.equal(await signOut.evaluate(el => el.closest('form').method), 'post');
  assert.deepEqual(await signOut.evaluate(el => [...new FormData(el.closest('form'))]), [['app', 'pahub'], ['path', '/']]);
  await page.keyboard.press('Home');
  assert.ok(await changePassword.evaluate(el => document.activeElement === el));
  await page.keyboard.press('Tab');
  await menu.waitFor({ state: 'hidden' });
  await account.click();
  await page.mouse.click(4, 4);
  await menu.waitFor({ state: 'hidden' });
  console.log(`Toolbar fits ${narrowWidths.length} widths; account keyboard controls and sign-out form passed`);

  // Open with the top-bar button; the input is focused.
  await page.getByTestId('global-search-button').click();
  const dialog = page.getByRole('dialog', { name: 'Search technical comments' });
  await dialog.waitFor();
  const input = dialog.getByRole('searchbox', { name: 'Search technical comments' });
  await page.waitForFunction(() => document.activeElement?.getAttribute('aria-label') === 'Search technical comments');
  await input.fill('ballast pump');
  await dialog.getByText('1 comment found').waitFor();
  const hit = dialog.locator('a.gsHit');
  assert.equal(await hit.count(), 1);
  assert.match(await hit.first().innerText(), /SRCH-A-100/);
  assert.equal(await dialog.locator('mark.gsMark').first().innerText(), 'Ballast');
  const href = await hit.first().getAttribute('href');
  assert.match(href, new RegExp('^/pcf/' + P + '/search-a1#comment='));
  await mkdir('hub-server/test/artifacts', { recursive: true });
  await dialog.screenshot({ path: 'hub-server/test/artifacts/global-search-current.png' });

  // Include other projects: only projects this reviewer can open.
  await dialog.getByLabel('Include my other projects').check();
  await dialog.getByText('2 comments found in 2 projects').waitFor();
  const groups = await dialog.locator('.gsGroupName').allInnerTexts();
  assert.deepEqual(groups, ['PG-VLEC-H2684', 'Bravo Vessel']);
  assert.equal(await dialog.getByText('Secret Vessel').count(), 0);
  assert.equal(await dialog.getByText('SRCH-C-300').count(), 0);
  await dialog.screenshot({ path: 'hub-server/test/artifacts/global-search-all.png' });

  // Enter failure and retry: a failed request must leave the same keyword searchable.
  let attempts = 0;
  await page.route('**/api/search/comments*', async route => {
    attempts++;
    if (attempts === 1) return route.fulfill({ status: 429, json: { error: 'Too many searches' } });
    if (attempts === 2) return route.abort('connectionrefused');
    if (attempts === 3) return route.fulfill({ status: 409, json: { error: 'Replaced by a newer search' } });
    return route.continue();
  });
  await input.fill('foundation');
  await input.press('Enter');
  await dialog.getByText('Search failed: Too many searches').waitFor();
  await input.press('Enter');
  await dialog.getByText(/Search failed: Failed to fetch/i).waitFor();
  await input.press('Enter');
  await dialog.getByText('Search failed: Replaced by a newer search').waitFor();
  await input.press('Enter');
  await dialog.getByText('1 comment found in 2 projects').waitFor();
  assert.equal(attempts, 4);
  await page.unroute('**/api/search/comments*');

  // Corrupt and then repair a fixture PCF. Partial responses support retry too.
  const file = storage.file(B, 'search-b1'), original = await readFile(file);
  await writeFile(file, '{');
  await input.fill('capacity');
  await input.press('Enter');
  await dialog.getByText(/Search results are incomplete: Bravo Vessel has 1 unreadable PCF drawing/).waitFor();
  await dialog.getByText('No matches in the comments that could be read.').waitFor();
  await writeFile(file, original);
  await input.press('Enter');
  await dialog.getByText('1 comment found in 2 projects').waitFor();
  assert.equal(await dialog.getByRole('alert').count(), 0);

  // Arrow keys move from the input into the results.
  await input.focus(); await page.keyboard.press('ArrowDown');
  assert.equal(await page.evaluate(() => document.activeElement?.classList.contains('gsHit')), true);

  // Escape closes; Ctrl+K reopens and the scope choice is remembered.
  await page.keyboard.press('Escape');
  await dialog.waitFor({ state: 'hidden' });
  await page.keyboard.press('Control+k');
  await dialog.waitFor();
  assert.equal(await dialog.getByLabel('Include my other projects').isChecked(), true);
  await input.fill('zzzz-no-such-text');
  await dialog.getByText('No comments match “zzzz-no-such-text”.').waitFor();

  // The cross-project link opens the other project's PCF focused on the comment.
  await input.fill('capacity calculation');
  await dialog.locator('a.gsHit').first().waitFor();
  const [pcf] = await Promise.all([context.waitForEvent('page'), dialog.locator('a.gsHit').first().click()]);
  await pcf.waitForLoadState();
  assert.match(pcf.url(), new RegExp('/pcf/' + B + '/search-b1#comment='));
  await pcf.locator('[data-comment-focus="true"]').waitFor({ timeout: 15000 });
  if (await dialog.isVisible()) {
    await page.keyboard.press('Escape');
    await dialog.waitFor({ state: 'hidden' });
  }
  await project.click();
  await page.getByRole('dialog', { name: 'Project Access Hall', exact: true }).waitFor();
  assert.deepEqual(errors, []);
  console.log('Global search browser smoke passed');
} finally {
  await browser?.close(); await hub?.close(); await rm(dir, { recursive: true, force: true });
  for (const [key, value] of Object.entries(prior)) if (value === undefined) delete process.env[key]; else process.env[key] = value;
}
