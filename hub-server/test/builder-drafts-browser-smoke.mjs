// Real file:// Builder editor, local Chromium storage and the bulk import UI.
import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { chromium } from '@playwright/test';
import { createHub } from '../dist/app.mjs';

const root = fileURLToPath(new URL('../..', import.meta.url));
const temp = await mkdtemp(path.join(tmpdir(), 'pahub-builder-drafts-'));
Object.assign(process.env, { PORT: '0', PAHUB_DATA_DIR: temp, PAPC_DB_PATH: path.join(temp, 'papc.db'), AUTH_MODE: 'legacy', API_TOKEN: '', ADMIN_PASSWORD: '', PAHUB_BASIC_AUTH: '' });
const pcf = '/api/pcf/proj-test-001/dwg-001/';
const parse = html => JSON.parse(html.match(/<script\b[^>]*id="pcf-data"[^>]*>([\s\S]*?)<\/script>/i)[1]);
const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVQIHWP4z8DwHwAFgAI/ScLbtAAAAABJRU5ErkJggg==', 'base64');
const channel = process.env.PAHUB_BROWSER_CHANNEL || 'chromium';
const errors = [];
const watch = page => { page.on('pageerror', e => errors.push(e.message)); return page; };
const first = page => page.locator('.editor[data-side="reply"]').first();
const state = page => page.locator('#save-state');
const waitSaved = page => page.waitForFunction(() => document.querySelector('#save-state').textContent.includes('Draft saved at'));
const closeModal = page => page.locator('#modal-footer [data-action=close-modal]').click();
async function open(context, file) {
  const page = watch(await context.newPage());
  await page.goto(pathToFileURL(file).href);
  await first(page).waitFor();
  return page;
}
async function createReply(page, destination) {
  const [download] = await Promise.all([page.waitForEvent('download'), page.locator('#save-btn').click()]);
  if (destination) await download.saveAs(destination);
  assert.match(await page.locator('#modal-body').textContent(), /Do not send the original email attachment/);
  assert.equal(await page.locator('#builder-unsent').isVisible(), false);
  await closeModal(page);
  return download.suggestedFilename();
}

let hub, browser, profile;
try {
  hub = await createHub({ host: '127.0.0.1' });
  hub.db.exec(await readFile(path.join(root, 'hub-server/test/fixtures/seed-test-data.sql'), 'utf8'));
  const origin = 'http://127.0.0.1:' + hub.port;
  browser = await chromium.launch({ channel });
  const hosted = watch(await browser.newPage());
  await hosted.goto(origin + '/pcf/proj-test-001/dwg-001');
  assert.equal(await hosted.locator('#save-btn').textContent(), 'Save');
  assert.equal(await hosted.locator('#builder-unsent').count(), 0);
  await hosted.locator('#add-btn').click();
  await hosted.locator('.editor[data-side="owner"]').first().fill('Owner note');
  await hosted.locator('#save-btn').click();
  await hosted.waitForFunction(() => document.querySelector('#save-state').textContent.includes('Saved to server'));
  const exported = await (await hosted.request.post(origin + pcf + 'exports', { headers: { Origin: origin }, data: {} })).json();
  const original = await (await hosted.request.get(origin + pcf + 'exports/' + exported.exportId + '/download')).text();
  assert.match(original, /name="pahub-template-version" content="8"/);
  const originalPath = path.join(temp, 'original.html'), reopenedPath = path.join(temp, 'attachment-copy.html');
  await writeFile(originalPath, original); await writeFile(reopenedPath, original);
  const userDataDir = path.join(temp, 'builder-profile');
  profile = await chromium.launchPersistentContext(userDataDir, { channel, acceptDownloads: true });
  let builder = await open(profile, originalPath);
  assert.equal(await builder.locator('#builder-unsent').isVisible(), false);
  assert.equal(await builder.locator('.editor[data-side="owner"]').first().getAttribute('contenteditable'), 'false');
  await first(builder).fill('Builder text and picture');
  await builder.locator('[data-action=attach][data-side=reply]').first().click();
  await builder.locator('#image-input').setInputFiles({ name: 'reply.png', mimeType: 'image/png', buffer: png });
  await builder.locator('.round-side:has(.editor[data-side="reply"]) .image-card').waitFor();
  await waitSaved(builder);
  assert.match(await builder.locator('#builder-unsent-text').innerText(), /1 reply/);
  assert.equal(await builder.evaluate(() => !window.dispatchEvent(new Event('beforeunload', { cancelable: true }))), true);
  await profile.close();
  profile = await chromium.launchPersistentContext(userDataDir, { channel, acceptDownloads: true });
  builder = await open(profile, reopenedPath);
  assert.equal(await first(builder).innerText(), 'Builder text and picture');
  assert.match(await builder.locator('#builder-restored-text').innerText(), /Restored 1 unfinished reply/);
  assert.equal(await builder.locator('.round-side:has(.editor[data-side="reply"]) .image-card').count(), 1);
  const artifacts = path.join(root, 'hub-server/test/artifacts');
  await mkdir(artifacts, { recursive: true });
  await builder.screenshot({ path: path.join(artifacts, 'builder-draft-restored.png') });
  const firstPath = path.join(temp, 'reply1.html'), secondPath = path.join(temp, 'reply2.html');
  assert.match(await createReply(builder, firstPath), /_reply-01\.html$/);
  assert.match(await state(builder).innerText(), /Send .*_reply-01\.html from Downloads/);
  const firstData = parse(await readFile(firstPath, 'utf8'));
  assert.equal(firstData.export.replySeq, 1);
  assert.match(firstData.export.replyClientId, /^[\da-f-]{36}$/i);
  assert.equal(firstData.comments[0].rounds[0].reply.images.length, 1);
  assert.equal(firstData.export.ownerHmac, parse(original).export.ownerHmac);
  await builder.close();
  builder = await open(profile, firstPath);
  assert.equal(await builder.locator('#builder-restored').isVisible(), false, 'no restore when file already includes draft');
  await first(builder).fill('Ready for return');
  assert.match(await createReply(builder, secondPath), /_reply-02\.html$/);
  const secondHtml = await readFile(secondPath, 'utf8'), second = parse(secondHtml);
  assert.equal(second.export.replyClientId, firstData.export.replyClientId);
  assert.equal(second.export.replySeq, 2);
  // A newer embedded round takes precedence over a differing older local draft.
  second.comments[0].rounds[0].updatedAt = '2099-01-01T00:00:00.000Z';
  Object.assign(second.comments[0].rounds[0].reply, { text: 'Newer file wins', html: 'Newer file wins' });
  const newerPath = path.join(temp, 'newer.html');
  await writeFile(newerPath, secondHtml.replace(/(<script\b[^>]*id="pcf-data"[^>]*>)[\s\S]*?(<\/script>)/i, (_, head, tail) => head + JSON.stringify(second).replace(/</g, '\\u003c') + tail));
  const newer = await open(profile, newerPath);
  assert.equal(await first(newer).innerText(), 'Newer file wins');
  assert.equal(await newer.locator('#builder-restored').isVisible(), false);
  await newer.close();
  const discard = await open(profile, originalPath);
  let nativeDialogs = 0; discard.on('dialog', async dialog => { nativeDialogs++; await dialog.dismiss(); });
  await discard.locator('#builder-discard').click();
  await discard.locator('#confirm-dialog').waitFor({ state: 'visible' });
  await discard.locator('#confirm-dialog [data-action=confirm-ok]').click();
  await discard.locator('#confirm-dialog').waitFor({ state: 'hidden' });
  assert.equal(nativeDialogs, 0, 'PCF must not open a native confirm dialog');
  assert.equal(await first(discard).innerText(), '');
  assert.equal(await discard.locator('#builder-unsent').isVisible(), false);
  await discard.close();
  const empty = await open(profile, originalPath);
  assert.equal(await empty.locator('#builder-restored').isVisible(), false);
  // Switch away before the debounce fires, then confirm the visibility flush persisted it.
  await first(empty).fill('Saved on visibility change');
  await empty.evaluate(() => {
    // Headless browsers may report both tabs visible. Exercise the actual handler deterministically.
    Object.defineProperty(document, 'hidden', { configurable: true, value: true });
    document.dispatchEvent(new Event('visibilitychange'));
  });
  await waitSaved(empty);
  await empty.close();
  const flushed = await open(profile, originalPath);
  assert.equal(await first(flushed).innerText(), 'Saved on visibility change');
  await flushed.close();

  // Playwright creates an isolated off-the-record context. Chromium may still
  // offer an ephemeral IDB there, so force the policy-denial path explicitly.
  const blocked = await browser.newContext({ acceptDownloads: true, viewport: { width: 390, height: 844 } });
  await blocked.addInitScript(() => { Object.defineProperty(window, 'indexedDB', { get() { throw new DOMException('Storage disabled by policy', 'SecurityError'); } }); });
  const degraded = await open(blocked, originalPath);
  assert.match(await state(degraded).innerText(), /This browser cannot save drafts/);
  await first(degraded).fill('Works with IndexedDB blocked');
  assert.match(await createReply(degraded), /_reply-01\.html$/);
  const plain = watch(await blocked.newPage());
  await plain.goto(pathToFileURL(path.join(root, 'pcf/template/PG-PCF-hub.html')).href);
  assert.equal(await plain.locator('#save-btn').textContent(), 'Save');
  assert.equal(await plain.locator('#builder-unsent').count(), 0);
  assert.doesNotMatch(await state(plain).innerText(), /save drafts/);

  await hosted.goto(origin + '/');
  await hosted.getByText('PG-VLEC-H2684', { exact: true }).first().click();
  await hosted.getByRole('button', { name: 'Import Builder Replies', exact: true }).first().click();
  await hosted.locator('input[accept*="application/zip"]').setInputFiles([originalPath, firstPath, secondPath]);
  await hosted.getByRole('button', { name: 'Preview replies', exact: true }).click();
  await hosted.getByText('No replies found — this may be the original attachment').waitFor();
  await hosted.getByRole('row').filter({ hasText: 'reply1.html' }).getByText(/Superseded/).waitFor();
  await hosted.getByText('Browser ' + firstData.export.replyClientId.slice(0, 6) + ' · Reply 02').waitFor();
  await hosted.screenshot({ path: path.join(artifacts, 'builder-versions-preview.png') });
  await hosted.getByRole('button', { name: 'Apply all clean', exact: true }).click();
  await hosted.getByText('Applied', { exact: true }).waitFor();
  const live = await (await hosted.request.get(origin + pcf + 'data')).json();
  assert.equal(live.data.comments[0].rounds[0].reply.text, 'Ready for return');
  assert.equal(live.data.comments[0].rounds[0].reply.images.length, 1);
  // A later file can add a new point after approval. Bulk apply must leave the decision to the owner.
  hub.db.prepare("UPDATE drawings SET status='Approved' WHERE id='dwg-001'").run();
  await builder.locator('#add-btn').click();
  await builder.locator('.comment:last-child .editor[data-side="reply"]').fill('New point after approval');
  const thirdPath = path.join(temp, 'reply3.html');
  await createReply(builder, thirdPath);
  await hosted.getByRole('button', { name: 'New import', exact: true }).click();
  await hosted.locator('input[accept*="application/zip"]').setInputFiles(thirdPath);
  await hosted.getByRole('button', { name: 'Preview replies', exact: true }).click();
  await hosted.getByRole('alert').filter({ hasText: 'new Builder items on approved drawings' }).waitFor();
  assert.equal(await hosted.getByRole('button', { name: 'Apply all clean', exact: true }).isDisabled(), true);
  const [review] = await Promise.all([
    hosted.waitForEvent('popup'),
    hosted.getByRole('button', { name: 'Review & reopen…' }).click()
  ]);
  await review.locator('#import-reopen-warning').waitFor();
  await review.locator('#import-apply').click();
  await hosted.getByText('Applied', { exact: true }).waitFor();
  assert.equal(hub.db.prepare("SELECT status FROM drawings WHERE id='dwg-001'").get().status, 'Reviewing');
  assert.deepEqual(errors, []);
  console.log('Builder file://: profile restart restored text + image, newer embedded data won, discard removed draft, policy fallback worked, reply-02 won bulk preview/apply, pageerrors=0');
} finally {
  await profile?.close(); await browser?.close(); await hub?.close(); await rm(temp, { recursive: true, force: true });
}
