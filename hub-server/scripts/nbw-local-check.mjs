// Optional cross-repository check, separate from CI's single-repository smoke tests.
// Run after hub:build with auth and nbworkbench installed beside PAhub.
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { mkdtemp, mkdir, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { build } from 'esbuild';
import { chromium, expect } from '@playwright/test';
import { createHub } from '../dist/app.mjs';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '../..');
const authRoot = resolve(root, '../auth'), nbwRoot = resolve(root, '../nbworkbench');
const dir = await mkdtemp(join(tmpdir(), 'pahub-three-services-'));
const artifacts = join(root, 'hub-server/test/artifacts');
const issuer = 'https://auth.local.test';
const project = 'proj-test-001';
let authDb, workbench, hub, browser;
const servers = [];
async function listen(serve, handler) {
  const server = serve({ fetch: handler, hostname: '127.0.0.1', port: 0 });
  servers.push(server);
  if (!server.listening) await once(server, 'listening');
  return 'http://127.0.0.1:' + server.address().port;
}

try {
  // Bundle the actual applications with their own dependencies, not test verifiers or fake service routes.
  const outfile = join(dir, 'upstream.mjs');
  await build({
    stdin: { contents: `
      export { serve } from '@hono/node-server';
      export { loadConfig } from './server/src/config.ts';
      export { createServices } from './server/src/services/index.ts';
      export { openDb, migrate } from './server/src/db/migrate.ts';
      export { createApp as createAuth } from './server/src/app.ts';
      export { createApp as createWorkbench } from '../nbworkbench/packages/api/src/app.ts';
      export { readConfig } from '../nbworkbench/packages/api/src/config.ts';
    `, resolveDir: authRoot },
    alias: { '@nbw/shared': join(nbwRoot, 'packages/shared/src/index.ts') },
    banner: { js: "import { createRequire } from 'node:module'; const require = createRequire(import.meta.url);" },
    bundle: true, platform: 'node', target: 'node24', format: 'esm', outfile,
  });
  const up = await import(pathToFileURL(outfile).href);
  const authConfig = up.loadConfig({ KJX_ENV: 'test', KJX_PUBLIC_URL: issuer, KJX_DATA_DIR: join(dir, 'auth') });
  authDb = up.openDb(authConfig.dbPath);
  up.migrate(authDb);
  const services = up.createServices(authConfig, authDb);
  services.keys.ensureActiveKey();
  services.grants.insertApp({ id: 'nbworkshop', name: 'NB Workbench', baseUrl: 'https://nb.local.test', isActive: true, roles: [{ id: 'admin', label: 'Admin' }], defaultRole: null });
  const credentials = await services.clients.create('pahub-test', 'PAhub', ['nbworkshop', 'kjx-auth'], ['directory:read', 'calendar:read', 'ship-schedules:read'], ['pahub']);
  const auth = await listen(up.serve, up.createAuth(services).fetch);
  const jwks = auth + '/.well-known/jwks.json';
  await mkdir(join(dir, 'web'));
  workbench = up.createWorkbench(up.readConfig({ NBW_ORIGIN: 'https://nb.local.test', KJX_ISSUER: issuer, KJX_JWKS_URL: jwks,
    NBW_DATA_DIR: join(dir, 'nbw'), NBW_DIST_DIR: join(dir, 'web') }));
  workbench.db.exec(`INSERT INTO holidays VALUES('holiday','2026-02-15','2026-02-23','Spring Festival');
    INSERT INTO working_days VALUES('work','2026-02-14','Make-up Saturday');
    UPDATE calendar_meta SET revision=3;
    INSERT INTO projects(id,name,color,sort_order,active,updated_at) VALUES('nb-project','Shipyard','#000',0,1,datetime('now'));
    INSERT INTO ships(id,project_id,hull_number,start_date,dock_in_date,dock_out_date,trial_date,delivery_date,contract_delivery_date,sort_order,updated_at)
      VALUES('stable-001','nb-project','H2684','2026-01-13','2026-02-07','2026-08-03','2026-09-05','2026-10-14','2026-10-27',0,datetime('now'));`);
  const nbw = await listen(up.serve, workbench.fetch);
  Object.assign(process.env, { PORT: '0', AUTH_MODE: 'kjx', KJX_ISSUER: issuer, KJX_PUBLIC_URL: issuer, KJX_AUDIENCE: 'pahub',
    KJX_JWKS_URL: jwks, KJX_INTERNAL_URL: auth, KJX_CLIENT_ID: 'pahub-test', KJX_CLIENT_SECRET: credentials.secret,
    NBW_SERVICE_URL: nbw, PAHUB_DATA_DIR: join(dir, 'hub'), PAPC_DB_PATH: join(dir, 'hub', 'papc.db'), PAPC_DIST_DIR: join(root, 'dist'),
    PAHUB_PUBLIC_ORIGIN: 'http://127.0.0.1', API_TOKEN: '', ADMIN_PASSWORD: '', PAHUB_BASIC_AUTH: '', ALLOW_CORS_ORIGIN: '' });
  delete process.env.PCF_GRANT_SECRET;
  hub = await createHub({ host: '127.0.0.1' });
  const origin = 'http://127.0.0.1:' + hub.port;
  hub.router.options.identity.publicOrigin = origin;
  hub.db.exec(await readFile(join(root, 'hub-server/test/fixtures/seed-test-data.sql'), 'utf8'));
  const manual = { hullNumber: 'H-2684', contractDelivery: '2026-12-18' };
  hub.db.prepare("INSERT INTO project_settings VALUES(?, 'projectSummary', ?)").run(project, JSON.stringify({ ships: [manual], shipOwner: 'Example Owner' }));
  const { token } = await services.tokens.signAppToken({ aud: 'pahub', sub: 'engineer_a', sid: 'test-session', username: 'manager',
    name: 'Project Manager', role: 'manager', title: null, disciplines: [], auth_admin: false }, 300);
  const headers = { 'X-Auth-Token': token };
  const get = async resource => {
    const res = await fetch(origin + '/api/' + resource, { headers });
    assert.equal(res.status, 200);
    return res.json();
  };
  const calendar = (await get('settings')).companyCalendar;
  assert.equal(calendar.stale, false);
  assert.equal(calendar.revision, 3);
  assert.equal(calendar.workingDays[0].date, '2026-02-14');
  const candidates = await get(`projects/${project}/ship-candidates?hull=h%202684`);
  assert.equal(candidates[0].nbwShipId, 'stable-001');
  assert.equal(candidates[0].contractDelivery, '2026-10-27');
  console.log('PASS: real OAuth, JWKS, calendar and schedule lookup');

  if (!process.argv.includes('--api-only')) {
    await mkdir(artifacts, { recursive: true });
    browser = await chromium.launch({ headless: true, channel: process.env.PAHUB_BROWSER_CHANNEL || 'chrome' });
    const page = await browser.newPage({ viewport: { width: 1440, height: 1000 }, timezoneId: 'Asia/Shanghai' });
    const errors = [];
    page.on('pageerror', error => errors.push(error.message));
    page.setDefaultTimeout(12000);
    // Inject only the short-lived test user token, and only on this loopback origin.
    await page.route('**/*', route => new URL(route.request().url()).origin === origin
      ? route.continue({ headers: { ...route.request().headers(), 'x-auth-token': token } }) : route.abort());
    const button = name => page.getByRole('button', { name, exact: true });
    const screenshot = name => page.screenshot({ animations: 'disabled', path: join(artifacts, `nbw-${name}.png`) });
    try {
      await page.goto(origin + '/?project=' + project);
      await page.locator('[data-drawing-list-root]').waitFor();
      await button('Config').click();
      await page.getByText('Company Work Calendar', { exact: true }).first().waitFor();
      await page.getByRole('combobox', { name: 'Company calendar year' }).selectOption('2026');
      await page.getByText('Make-up Saturday').scrollIntoViewIfNeeded();
      await screenshot('calendar');
      workbench.db.exec('UPDATE calendar_meta SET revision=4');
      const refreshed = page.waitForResponse(r => r.url().endsWith('/work-calendar/refresh'));
      await button('Refresh calendar').click();
      assert.equal((await (await refreshed).json()).revision, 4);
      await button('Link ship 1 to NBW').click();
      await page.getByRole('dialog').getByRole('button', { name: 'Search', exact: true }).click();
      await page.getByRole('radio').check();
      await page.getByRole('region', { name: 'Six milestone comparison' }).waitFor();
      await screenshot('link');
      const saved = page.waitForResponse(r => r.request().method() === 'PATCH' && r.url().endsWith('/' + project));
      await button('Link ship').click();
      await button('Unlink ship 1').waitFor();
      assert.equal((await saved).status(), 200);
      await button('Unlink ship 1').scrollIntoViewIfNeeded();
      await screenshot('linked');
      await button('Activity').click();
      await expect(page.getByRole('cell', { name: '05 Sep 2026' })).toBeVisible();
      await expect(page.getByRole('cell', { name: '27 Oct 2026' })).toBeVisible();
      await expect(page.locator('.shipDetailLane')).toHaveCount(4);
      await expect(page.locator('.shipVariance')).toHaveText('13d early');
      await page.locator('.shipSheet').screenshot({ path: join(artifacts, 'nbw-single.png') });
      await screenshot('report');
      await page.emulateMedia({ media: 'print' });
      await expect(page.locator('.shipGantt')).toBeVisible();
      await expect(page.getByRole('cell', { name: '05 Sep 2026' })).toBeVisible();
      await page.pdf({ path: join(artifacts, 'nbw-report.pdf'), format: 'A4', printBackground: true });
      await page.emulateMedia({ media: 'screen' });
      workbench.db.exec("UPDATE ships SET hull_number='H2699',trial_date='',contract_delivery_date=''");
      await expect(page.getByRole('cell', { name: '05 Sep 2026' })).toBeVisible();
      await button('Refresh schedules').click();
      await expect(page.locator('.paReportShipTable tbody tr td:first-child')).toContainText('H2699');
      await expect(page.locator('.shipPoint.seaTrial')).toHaveCount(0);
      await expect(page.locator('.shipPoint.contractDelivery')).toHaveCount(0);
      await button('Config').click();
      await expect(page.locator('.paShipReadOnlyHull')).toContainText('H2699');
      await expect(page.locator('.paShipReadOnlyValue').nth(3)).toHaveText('—');
      await expect(page.locator('.paShipReadOnlyValue').nth(5)).toHaveText('—');
      workbench.db.exec("UPDATE ships SET id='recreated'");
      await button('Refresh schedules').click();
      await expect(page.locator('.paShipReadOnlyHull')).toContainText('Stale');
      const unlinked = page.waitForResponse(r => r.request().method() === 'PATCH' && r.url().endsWith('/' + project));
      await button('Unlink ship 1').click();
      await expect(page.locator('.paConfigShipTable input[type=date]').last()).toHaveValue('2026-12-18');
      assert.equal((await unlinked).status(), 200);
      const date = n => new Date(Date.UTC(2026, 0, 1 + n)).toISOString().slice(0, 10);
      const ships = Array.from({ length: 7 }, (_, i) => ({
        hullNumber: `H${2684 + i}`, steelCutting: date(54 * i), keelLaying: date(56 * i + 137),
        launching: date(58 * i + 256), seaTrial: i === 1 ? '' : date(54 * i + 318),
        delivery: date(55 * i + 365), contractDelivery: date(55 * i + [381, 351, 365, 375, 392, 346, 370][i]),
      }));
      const configured = await fetch(`${origin}/api/projects/${project}`, { method: 'PATCH',
        headers: { ...headers, Origin: origin, 'Content-Type': 'application/json' },
        body: JSON.stringify({ conf: { projectSummary: { shipOwner: 'Example Owner', milestoneUpdateDate: '2026-12-15', ships } } }) });
      assert.equal(configured.status, 200);
      await page.reload();
      await page.locator('[data-drawing-list-root]').waitFor();
      await button('Activity').click();
      await expect(page.locator('.shipGantt')).toHaveCount(2);
      await expect(page.locator('.shipHullLane')).toHaveCount(7);
      await expect(page.locator('.shipVariance').nth(1)).toHaveText('14d late');
      await expect(page.locator('.shipVariance').nth(2)).toHaveText('On date');
      await page.evaluate(() => document.fonts.ready);
      await page.locator('.shipSheet').first().screenshot({ path: join(artifacts, 'nbw-fleet.png') });
      for (const media of ['screen', 'print']) {
        await page.emulateMedia({ media });
        const fits = await page.locator('.shipSheet').evaluateAll(sheets => sheets.every(sheet => {
          const area = sheet.closest('.report-page-content');
          return area.scrollHeight <= area.clientHeight + 2 && sheet.scrollWidth <= sheet.clientWidth + 2 &&
            [...sheet.querySelectorAll('.shipLane > :first-child, th, td')].every(cell => cell.scrollWidth <= cell.clientWidth + 1);
        }));
        assert.ok(fits, `All ship schedules must fit in the ${media} A4 content area`);
      }
      await page.pdf({ path: join(artifacts, 'nbw-fleet.pdf'), format: 'A4', printBackground: true });
      assert.deepEqual(errors, []);
      console.log('PASS: browser calendar refresh, binding, report, print, rename, clearing dates, stale snapshot and unlink');
    } catch (error) {
      await screenshot('failure');
      console.error('Browser errors:', errors);
      throw error;
    }
  }
} finally {
  await browser?.close();
  await hub?.close();
  for (const server of servers.reverse()) await new Promise(resolve => server.close(resolve));
  workbench?.close();
  authDb?.close();
  await rm(dir, { recursive: true, force: true });
}
