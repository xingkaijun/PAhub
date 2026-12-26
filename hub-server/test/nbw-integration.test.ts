import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
import { createHub } from '../src/app.ts';
import { createKjxTestSigner, createKjxVerifier } from '../src/kjx-auth-client.ts';
import { createNbwClient, NbwRequestError, NBW_SCOPES, type NbwClient } from '../src/nbw-client.ts';
import { NbwShips } from '../src/nbw-ships.ts';
import { projectDateKey } from '../../lib/deadline.ts';
import { updateBuilderReplyPapcStatus } from '../src/pcf-builder-replies.ts';

const project = 'proj-test-001', base = '/api/projects/' + project;
const remote = { shipId: 'ship-1', hullNumber: 'H2401', startDate: '2026-01-01', dockInDate: '2026-02-01',
  dockOutDate: '2026-03-01', trialDate: '2026-03-02', deliveryDate: '2026-03-04', contractDeliveryDate: '2026-03-07' };
const manual = { hullNumber: 'H-2401', contractDelivery: '2026-04-18' };
const linked = { ships: [{ ...manual, nbwShipId: remote.shipId }] };

async function fixture(nbw: NbwClient, nbwShips: ConstructorParameters<typeof NbwShips>[2] = { cacheMs: 0, log: () => {} }) {
  const dir = await mkdtemp(join(tmpdir(), 'pahub-nbw-test-'));
  const env = { PORT: '0', AUTH_MODE: 'kjx', PAHUB_DATA_DIR: dir, PAPC_DB_PATH: join(dir, 'papc.db'),
    PAHUB_PUBLIC_ORIGIN: 'https://hub.test', KJX_PUBLIC_URL: 'https://auth.test', PCF_GRANT_SECRET: '' };
  const prior = Object.entries(env).map(([key]) => [key, process.env[key]] as const);
  Object.assign(process.env, env);
  delete process.env.PCF_GRANT_SECRET;
  const signer = createKjxTestSigner();
  const verifier = createKjxVerifier({ issuer: 'https://auth.kjxing.com', audience: 'pahub', jwksUrl: 'http://test/keys', fetch: signer.fetch });
  const hub = await createHub({ host: '127.0.0.1', nbw, verifier, nbwShips });
  hub.db.exec(await readFile('hub-server/test/fixtures/seed-test-data.sql', 'utf8'));
  for (const role of ['viewer', 'manager', 'reviewer']) hub.db.prepare('INSERT INTO project_team_reviewers VALUES(?,?)').run(project, role);
  const request = (url: string, role = 'manager', body?: unknown, method = body ? 'PATCH' : 'GET', id = role) =>
    fetch(`http://127.0.0.1:${hub.port}${url}`, { method, body: body ? JSON.stringify(body) : undefined,
      headers: { 'X-Auth-Token': signer.signUser('pahub', { role, sub: id, username: id }), Origin: env.PAHUB_PUBLIC_ORIGIN, 'Content-Type': 'application/json' } });
  const patch = (summary: unknown, previous: unknown = null, role = 'manager') =>
    request(base, role, { conf: { projectSummary: summary }, confBase: { projectSummary: previous } });
  return { hub, request, patch, async close() {
    await hub.close();
    for (const [key, value] of prior) if (value === undefined) delete process.env[key]; else process.env[key] = value;
    await rm(dir, { recursive: true, force: true });
  } };
}

test('service client uses a distinct audience, shares only an in-flight token and rejects unsafe origins', async () => {
  const env = { NBW_SERVICE_URL: 'http://127.0.0.1:8791', KJX_CLIENT_ID: 'hub-test', KJX_CLIENT_SECRET: 'test-secret' };
  assert.equal(createNbwClient({}), undefined);
  for (const url of ['http://example.test', 'https://user@example.test', 'https://example.test/api', 'https://example.test/?a=b']) {
    assert.throws(() => createNbwClient({ ...env, NBW_SERVICE_URL: url }));
  }
  let requests = 0;
  const resources: string[] = [];
  const client = createNbwClient(env, async (url, init) => {
    assert.equal(init?.redirect, 'error');
    if (String(url).endsWith('/oauth/token')) {
      requests++;
      assert.equal(new URLSearchParams(String(init?.body)).get('audience'), 'nbworkshop');
      return Response.json({ access_token: 'test-token', expires_in: 600 });
    }
    assert.equal(new Headers(init?.headers).get('Authorization'), 'Bearer test-token');
    resources.push(String(url));
    return Response.json({});
  })!;
  await Promise.all([client.calendar(), client.schedules({ hull: 'H 2401' })]);
  await client.schedules({ shipId: 'a&b' });
  assert.equal(requests, 1);
  assert.deepEqual(resources, ['work-calendar', 'ship-schedules?hull=H+2401', 'ship-schedules?shipId=a%26b'].map(s => env.NBW_SERVICE_URL + '/api/service/' + s));
});

test('schedule links: scoped lookup, conflict-safe PATCH, offline cache, no rebinding by hull, explicit empty values and unlink', async () => {
  let ships = [remote], offline = false;
  const queries: unknown[] = [];
  const f = await fixture({ calendar: async () => ({ revision: 1, holidays: [], workingDays: [] }), schedules: async query => {
    queries.push(query);
    if (offline) throw new Error('upstream unavailable');
    return { ships };
  } });
  const candidates = base + '/ship-candidates?hull=h-2401';
  const snapshots = async () => (await f.request(base + '/ship-schedules?shipId=unrelated', 'viewer')).json();
  const linkedIds = (body: any) => body.conf.projectSummary.ships.map((s: any) => s.nbwShipId);
  try {
    assert.equal((await f.request(candidates, 'reviewer')).status, 403);
    assert.equal((await f.request(candidates, 'manager', undefined, 'GET', 'outsider')).status, 403);
    assert.equal((await f.patch(linked, null, 'viewer')).status, 403);
    assert.deepEqual(await snapshots(), []);
    assert.deepEqual(queries, [], 'no upstream lookup for users who cannot link');
    // Indistinguishable twins are never linked, even when the save re-runs the search.
    ships = [remote, { ...remote, hullNumber: 'h-2401', shipId: 'duplicate' }];
    assert.equal((await (await f.request(candidates)).json()).length, 2);
    const twins = await f.patch(linked);
    assert.equal(twins.status, 200);
    const twinBody = await twins.json();
    assert.deepEqual(linkedIds(twinBody), [undefined]);
    assert.equal(twinBody.shipLinkWarnings[0].reason, 'mismatch');
    ships = [remote, { ...remote, shipId: 'other', trialDate: '' }];
    const found = await (await f.request(candidates)).json();
    assert.equal(found[0].seaTrial, remote.trialDate);
    const before = queries.length;
    const ok = await f.patch(linked, twinBody.conf.projectSummary);
    assert.equal(ok.status, 200);
    const okBody = await ok.json();
    assert.deepEqual(linkedIds(okBody), ['ship-1']);
    assert.equal(okBody.shipLinkWarnings, undefined);
    assert.equal(queries.length, before, 'a fresh search result links without another upstream call');
    // Manual dates of a linked row are server-owned: a stale client's edit is ignored, not fatal.
    const locked = await f.patch({ ships: [{ ...linked.ships[0], delivery: '2026-05-01' }] }, linked);
    assert.equal(locked.status, 200);
    const lockedBody = await locked.json();
    assert.equal(lockedBody.conf.projectSummary.ships[0].delivery, undefined);
    assert.equal(lockedBody.shipLinkWarnings[0].reason, 'locked');
    assert.equal((await f.patch({ ships: [] }, null)).status, 409);
    offline = true;
    const cached = (await snapshots())[0];
    assert.equal(cached.stale, true);
    assert.equal(cached.status, 'stale');
    assert.deepEqual(cached.ship, found[0]);
    offline = false;
    ships = [{ ...remote, hullNumber: 'H9999', trialDate: '', contractDeliveryDate: '' }];
    const fresh = (await snapshots())[0];
    assert.equal(fresh.stale, false);
    assert.equal(fresh.status, 'ok');
    assert.deepEqual(fresh.ship, { ...found[0], hullNumber: 'H9999', seaTrial: '', contractDelivery: '' });
    // R7/R8: bad data, all-bad rows or another ship is not confirmation of deletion; the last snapshot stays stale.
    for (const broken of [
      [{ ...remote, shipId: 'recreated' }],
      [{ ...remote, dockOutDate: '2026-02-30' }],
      [{ ...remote, dockInDate: '2026-13-01' }, { ...remote, dockOutDate: '2026-02-29' }],
    ]) {
      ships = broken;
      const item = (await snapshots())[0];
      assert.deepEqual(item, { ...fresh, stale: true, status: 'stale' });
      assert.deepEqual(queries.at(-1), { shipId: 'ship-1' });
    }
    // M4: an empty answer means NB Workbench deleted the ship.
    ships = [];
    assert.deepEqual((await snapshots())[0], { ...fresh, stale: true, status: 'not_found' });
    // R8: once deletion is confirmed, later bad data or an outage cannot bring the old dates back as stale.
    for (const broken of [
      [{ ...remote, shipId: 'recreated' }],
      [{ ...remote, dockOutDate: '2026-02-30' }],
      [{ ...remote, dockInDate: '2026-13-01' }, { ...remote, dockOutDate: '2026-02-29' }],
    ]) {
      ships = broken;
      const item = (await snapshots())[0];
      assert.deepEqual(item, { ...fresh, stale: true, status: 'not_found' });
      assert.deepEqual(queries.at(-1), { shipId: 'ship-1' });
    }
    offline = true;
    assert.deepEqual((await snapshots())[0], { ...fresh, stale: true, status: 'not_found' });
    offline = false;
    // A valid schedule with the same ID clears the confirmed deletion, and a later outage is stale again.
    ships = [{ ...remote, hullNumber: 'H9999', deliveryDate: '2026-03-09' }];
    const recovered = (await snapshots())[0];
    assert.equal(recovered.stale, false);
    assert.equal(recovered.status, 'ok');
    assert.equal(recovered.ship?.delivery, '2026-03-09');
    offline = true;
    assert.deepEqual((await snapshots())[0], { ...recovered, stale: true, status: 'stale' });
    offline = false;
    const unlinked = await f.patch({ ships: [manual] }, linked);
    assert.deepEqual((await unlinked.json()).conf.projectSummary.ships, [manual]);
    assert.deepEqual(await snapshots(), []);
    assert.equal(f.hub.db.prepare('SELECT COUNT(*) AS n FROM nbw_ship_snapshots').get()?.n, 0);
    assert.deepEqual(f.hub.db.prepare("SELECT action FROM audit_log WHERE action LIKE 'NBW_SHIP_%' ORDER BY rowid").all().map(r => r.action), ['NBW_SHIP_LINK', 'NBW_SHIP_UNLINK']);
  } finally { await f.close(); }
});

test('M5: an expired or lost search result is re-checked on save, and a failed link never fails the drawings saved with it', async () => {
  let ships = [remote], offline = false, now = Date.parse('2026-12-01T00:00:00Z');
  const queries: unknown[] = [];
  const f = await fixture({ calendar: async () => ({ revision: 1, holidays: [], workingDays: [] }), schedules: async query => {
    queries.push(query);
    if (offline) throw new NbwRequestError('NB Workbench unreachable: timeout', 'network');
    return { ships };
  } }, { cacheMs: 0, log: () => {}, now: () => now });
  const candidates = base + '/ship-candidates?hull=h-2401';
  const drawingEdit = (title: string) => ({ id: 'dwg-001', changes: { title } });
  let saved: unknown = null;
  const save = async (title: string) => {
    const response = await f.request(base, 'manager', { conf: { projectSummary: linked }, confBase: { projectSummary: saved }, updatedDrawings: [drawingEdit(title)] });
    const body = await response.clone().json();
    if (body.conf) saved = body.conf.projectSummary;
    return response;
  };
  const title = () => f.hub.db.prepare("SELECT title FROM drawings WHERE id='dwg-001'").get()?.title;
  try {
    assert.equal((await f.request(candidates)).status, 200);
    now += 11 * 60 * 1000; // the 10-minute search window has passed
    // NB Workbench is down: the drawing edit is saved, the ship stays unlinked with a clear reason.
    offline = true;
    const down = await save('Saved while NBW down');
    assert.equal(down.status, 200);
    const downBody = await down.json();
    assert.equal(title(), 'Saved while NBW down');
    assert.equal(downBody.conf.projectSummary.ships[0].nbwShipId, undefined);
    assert.equal(downBody.conf.projectSummary.ships[0].contractDelivery, manual.contractDelivery);
    assert.equal(downBody.shipLinkWarnings[0].reason, 'unavailable');
    assert.match(downBody.shipLinkWarnings[0].message, /unavailable/);
    // Upstream deleted the hull: reported as not found.
    offline = false;
    ships = [];
    const gone = await (await save('Saved after delete')).json();
    assert.equal(title(), 'Saved after delete');
    assert.equal(gone.shipLinkWarnings[0].reason, 'not_found');
    // Upstream back: the expired selection is confirmed by repeating the hull search.
    ships = [remote];
    const recovered = await (await save('Linked late')).json();
    assert.equal(recovered.shipLinkWarnings, undefined);
    assert.equal(recovered.conf.projectSummary.ships[0].nbwShipId, 'ship-1');
    assert.deepEqual(queries.at(-1), { hull: 'H-2401' });
    assert.equal(f.hub.db.prepare('SELECT COUNT(*) AS n FROM nbw_ship_snapshots').get()?.n, 1);
  } finally { await f.close(); }
});

test('M2: ship schedules are cached per project and one outage stops further upstream calls in that refresh', async () => {
  const f = await fixture({ calendar: async () => ({ revision: 1, holidays: [], workingDays: [] }), schedules: async () => ({ ships: [] }) });
  try {
    const logs: string[] = [];
    let now = 1_000_000, calls = 0, down = true;
    const client: NbwClient = {
      calendar: async () => ({}),
      schedules: async query => {
        calls++;
        await new Promise(resolve => setTimeout(resolve, 5));
        if (down) throw new NbwRequestError('NB Workbench unreachable: timeout', 'network');
        const id = (query as { shipId: string }).shipId;
        return { ships: [{ ...remote, shipId: id }] };
      },
    };
    const ids = Array.from({ length: 10 }, (_, i) => `ship-${i}`);
    f.hub.db.prepare("INSERT INTO project_settings(project_id,setting_key,setting_value) VALUES(?, 'projectSummary', ?) ON CONFLICT(project_id,setting_key) DO UPDATE SET setting_value=excluded.setting_value")
      .run(project, JSON.stringify({ ships: ids.map(id => ({ hullNumber: 'H2401', nbwShipId: id })) }));
    const ships = new NbwShips(f.hub.db, client, { now: () => now, log: message => logs.push(message) });
    const first = await ships.refresh(project);
    assert.equal(first.length, 10);
    assert.ok(first.every(item => item.stale && item.status === 'stale'));
    assert.ok(calls <= 4, `stopped after the first failure wave, made ${calls} calls`);
    assert.ok(logs.some(line => /stopped early/.test(line)));
    const afterOutage = calls;
    await ships.refresh(project);
    assert.equal(calls, afterOutage, 'served from the 30 s cache');
    down = false;
    now += 31_000;
    const fresh = await ships.refresh(project);
    assert.ok(fresh.every(item => !item.stale && item.status === 'ok'));
    assert.equal(calls, afterOutage + 10);
    // Cached copies are not shared mutable state.
    fresh[0].ship!.hullNumber = 'mutated';
    assert.equal((await ships.refresh(project))[0].ship!.hullNumber, 'H2401');
    assert.equal(calls, afterOutage + 10);
  } finally { await f.close(); }
});

test('M2: a token failure is requested once per refresh, not once per ship', async () => {
  let tokenCalls = 0, resourceCalls = 0;
  const client = createNbwClient({ NBW_SERVICE_URL: 'http://127.0.0.1:8791', KJX_CLIENT_ID: 'hub-test', KJX_CLIENT_SECRET: 'test-secret' }, async url => {
    if (String(url).endsWith('/oauth/token')) {
      tokenCalls++;
      await new Promise(resolve => setTimeout(resolve, 5));
      return new Response('down', { status: 503 });
    }
    resourceCalls++;
    return Response.json({ ships: [] });
  }, { log: () => {} })!;
  const f = await fixture({ calendar: async () => ({ revision: 1, holidays: [], workingDays: [] }), schedules: async () => ({ ships: [] }) });
  try {
    f.hub.db.prepare("INSERT INTO project_settings(project_id,setting_key,setting_value) VALUES(?, 'projectSummary', ?) ON CONFLICT(project_id,setting_key) DO UPDATE SET setting_value=excluded.setting_value")
      .run(project, JSON.stringify({ ships: Array.from({ length: 9 }, (_, i) => ({ hullNumber: 'H1', nbwShipId: `s${i}` })) }));
    const result = await new NbwShips(f.hub.db, client, { log: () => {} }).refresh(project);
    assert.equal(result.length, 9);
    assert.equal(tokenCalls, 1);
    assert.equal(resourceCalls, 0);
  } finally { await f.close(); }
});

test('M3: one ship row with control characters is skipped or cleaned instead of failing the hull search', async () => {
  const logs: string[] = [];
  const f = await fixture({ calendar: async () => ({ revision: 1, holidays: [], workingDays: [] }), schedules: async () => ({ ships: [
    { ...remote, hullNumber: 'H2401\t' },
    { ...remote, shipId: 'bad\nid', hullNumber: 'H2401', startDate: '2025-01-01' },
    { ...remote, shipId: 'ship-2', startDate: 'not-a-date' },
  ] }) }, { cacheMs: 0, log: message => logs.push(message) });
  try {
    const response = await f.request(base + '/ship-candidates?hull=H2401');
    assert.equal(response.status, 200);
    const found = await response.json();
    assert.deepEqual(found.map((s: any) => [s.nbwShipId, s.hullNumber]), [['ship-1', 'H2401']]);
    assert.ok(logs.some(line => /skipped 2 invalid ship row\(s\) at index 1, 2/.test(line)));
  } finally { await f.close(); }
});

const storedShip = (shipId: string, delivery = '2026-03-04') => ({ nbwShipId: shipId,
  hullNumber: shipId === 'ship-gone' ? 'H2402' : 'H2401', steelCutting: '2026-01-01', keelLaying: '2026-02-01',
  launching: '2026-03-01', seaTrial: '2026-03-02', delivery, contractDelivery: '2026-03-07' });

const insertLinkedSummary = (db: any, ships: unknown[] = linked.ships) => db.prepare(
  "INSERT INTO project_settings(project_id,setting_key,setting_value) VALUES(?, 'projectSummary', ?) ON CONFLICT(project_id,setting_key) DO UPDATE SET setting_value=excluded.setting_value"
).run(project, JSON.stringify({ ships }));

test('R7: impossible dates in a hull search are skipped per row while valid rows and optional empty dates are returned', async () => {
  const logs: string[] = [];
  const rows = [
    { ...remote, shipId: 'ship-1', hullNumber: 'H2401' },
    { ...remote, shipId: 'bad-month', hullNumber: 'H2401', dockInDate: '2026-13-01' },
    { ...remote, shipId: 'bad-leap', hullNumber: 'H2401', dockInDate: '2026-02-29' },
    { ...remote, shipId: 'bad-required', hullNumber: 'H2401', deliveryDate: '2026-02-30' },
    { ...remote, shipId: 'bad-optional', hullNumber: 'H2401', trialDate: '2026-04-31' },
    { ...remote, shipId: 'bad-text', hullNumber: 'H2401', startDate: 'not-a-date' },
    { ...remote, shipId: 'ship-2', hullNumber: 'H2401', trialDate: '', contractDeliveryDate: '' },
    { ...remote, shipId: 'ship-leap', hullNumber: 'H2401', startDate: '2024-01-01', dockInDate: '2024-02-29',
      dockOutDate: '2024-03-01', trialDate: '', deliveryDate: '2024-04-01', contractDeliveryDate: '' },
  ];
  const f = await fixture({ calendar: async () => ({ revision: 1, holidays: [], workingDays: [] }), schedules: async () => ({ ships: rows }) },
    { cacheMs: 0, log: message => logs.push(message) });
  try {
    const response = await f.request(base + '/ship-candidates?hull=H2401');
    assert.equal(response.status, 200);
    const found = await response.json();
    assert.deepEqual(found.map((s: any) => s.nbwShipId), ['ship-1', 'ship-2', 'ship-leap']);
    assert.deepEqual(found[0], { nbwShipId: 'ship-1', hullNumber: 'H2401', steelCutting: '2026-01-01', keelLaying: '2026-02-01',
      launching: '2026-03-01', seaTrial: '2026-03-02', delivery: '2026-03-04', contractDelivery: '2026-03-07' });
    assert.equal(found[1].seaTrial, '');
    assert.equal(found[1].contractDelivery, '');
    assert.equal(found[2].keelLaying, '2024-02-29');
    assert.ok(logs.some(line => /skipped 5 invalid ship row\(s\) at index 1, 2, 3, 4, 5/.test(line)), logs.join('\n'));
  } finally { await f.close(); }
});

test('R8: confirmed deletion stays not_found through 30 s cache reuse, outage and expiry until a valid same-ID snapshot returns', async () => {
  let now = 1_000_000, calls = 0, mode: 'valid' | 'empty' | 'outage' = 'valid';
  const client: NbwClient = {
    calendar: async () => ({}),
    schedules: async () => {
      calls++;
      if (mode === 'outage') throw new NbwRequestError('NB Workbench unreachable: timeout', 'network');
      return { ships: mode === 'empty' ? [] : [remote] };
    },
  };
  const f = await fixture({ calendar: async () => ({ revision: 1, holidays: [], workingDays: [] }), schedules: async () => ({ ships: [] }) });
  try {
    insertLinkedSummary(f.hub.db);
    const ships = new NbwShips(f.hub.db, client, { now: () => now, cacheMs: 30000, log: () => {} });
    const first = (await ships.refresh(project))[0];
    assert.deepEqual(first, { nbwShipId: 'ship-1', ship: storedShip('ship-1'), syncedAt: new Date(now).toISOString(), stale: false, status: 'ok' });
    assert.equal(calls, 1);
    now += 30001;
    mode = 'empty';
    const gone = (await ships.refresh(project))[0];
    assert.deepEqual(gone, { ...first, stale: true, status: 'not_found' });
    assert.equal(calls, 2);
    assert.deepEqual((await ships.refresh(project))[0], gone, 'the 30 s cache keeps the confirmed deletion');
    assert.equal(calls, 2);
    now += 30001;
    mode = 'outage';
    const outageGone = (await ships.refresh(project))[0];
    assert.deepEqual(outageGone, gone, 'after cache expiry the outage still reports not_found');
    assert.equal(calls, 3);
    now += 30001;
    mode = 'valid';
    const restored = (await ships.refresh(project))[0];
    assert.equal(restored.status, 'ok');
    assert.equal(restored.stale, false);
    assert.deepEqual(restored.ship, storedShip('ship-1'));
    assert.equal(calls, 4);
  } finally { await f.close(); }
});

test('R8: a confirmed deletion with no prior successful snapshot keeps syncedAt null after failures and restart', async () => {
  let offline = false;
  const client: NbwClient = {
    calendar: async () => ({}),
    schedules: async () => {
      if (offline) throw new NbwRequestError('NB Workbench unreachable', 'network');
      return { ships: [] };
    },
  };
  const f = await fixture({ calendar: async () => ({ revision: 1, holidays: [], workingDays: [] }), schedules: async () => ({ ships: [] }) });
  try {
    insertLinkedSummary(f.hub.db);
    const ships = new NbwShips(f.hub.db, client, { cacheMs: 0, log: () => {} });
    const confirmed = (await ships.refresh(project))[0];
    assert.deepEqual(confirmed, { nbwShipId: 'ship-1', ship: null, syncedAt: null, stale: true, status: 'not_found' });
    offline = true;
    assert.deepEqual((await ships.refresh(project))[0], confirmed, 'a later outage must not expose the confirmation time as syncedAt');
    const restarted = new NbwShips(f.hub.db, client, { cacheMs: 0, log: () => {} });
    assert.deepEqual((await restarted.refresh(project))[0], confirmed, 'a restart must not expose the confirmation time as syncedAt');
    const row = f.hub.db.prepare('SELECT payload,missing FROM nbw_ship_snapshots WHERE project_id=? AND ship_id=?').get(project, 'ship-1') as any;
    assert.equal(row.payload, 'null');
    assert.equal(Number(row.missing), 1);
  } finally { await f.close(); }
});

test('R8: a legacy snapshot table without the missing column upgrades in place and keeps old snapshots stale until confirmed deleted', async () => {
  let offline = true;
  const client: NbwClient = {
    calendar: async () => ({}),
    schedules: async () => {
      if (offline) throw new NbwRequestError('NB Workbench unreachable', 'network');
      return { ships: [] };
    },
  };
  const f = await fixture({ calendar: async () => ({ revision: 1, holidays: [], workingDays: [] }), schedules: async () => ({ ships: [] }) });
  try {
    const { db } = f.hub;
    insertLinkedSummary(db);
    db.exec('DROP TABLE nbw_ship_snapshots');
    db.exec(`CREATE TABLE nbw_ship_snapshots (
      project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
      ship_id TEXT NOT NULL, payload TEXT NOT NULL, synced_at TEXT NOT NULL,
      PRIMARY KEY(project_id,ship_id))`);
    const oldShip = storedShip('ship-1');
    db.prepare('INSERT INTO nbw_ship_snapshots VALUES(?,?,?,?)').run(project, 'ship-1', JSON.stringify(oldShip), '2026-12-20T01:00:00.000Z');
    const ships = new NbwShips(db, client, { cacheMs: 0, log: () => {} });
    assert.ok(db.prepare('PRAGMA table_info(nbw_ship_snapshots)').all().some(row => String((row as any).name) === 'missing'));
    assert.deepEqual((await ships.refresh(project))[0], { nbwShipId: 'ship-1', ship: oldShip, syncedAt: '2026-12-20T01:00:00.000Z', stale: true, status: 'stale' });
    offline = false;
    assert.deepEqual((await ships.refresh(project))[0], { nbwShipId: 'ship-1', ship: oldShip, syncedAt: '2026-12-20T01:00:00.000Z', stale: true, status: 'not_found' });
    offline = true;
    const restarted = new NbwShips(db, client, { cacheMs: 0, log: () => {} });
    const afterRestart = (await restarted.refresh(project))[0];
    assert.equal(afterRestart.status, 'not_found');
    assert.equal(afterRestart.stale, true);
    assert.equal(afterRestart.syncedAt, '2026-12-20T01:00:00.000Z');
  } finally { await f.close(); }
});

test('R8: confirmed deletion survives hub restart while healthy snapshots stay stale, and a valid same-ID schedule restores it', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'pahub-nbw-restart-'));
  const env = { PORT: '0', AUTH_MODE: 'kjx', PAHUB_DATA_DIR: dir, PAPC_DB_PATH: join(dir, 'papc.db'),
    PAHUB_PUBLIC_ORIGIN: 'https://hub.test', KJX_PUBLIC_URL: 'https://auth.test' };
  const prior = Object.entries(env).map(([key]) => [key, process.env[key]] as const);
  Object.assign(process.env, env);
  delete process.env.PCF_GRANT_SECRET;
  const signer = createKjxTestSigner();
  const verifier = createKjxVerifier({ issuer: 'https://auth.kjxing.com', audience: 'pahub', jwksUrl: 'http://test/keys', fetch: signer.fetch });
  let mode: 'valid' | 'gone' | 'bad-gone' | 'outage' | 'recovered' = 'valid';
  const upstream = (shipId: string, deliveryDate = '2026-03-04') => ({ ...remote, shipId,
    hullNumber: shipId === 'ship-gone' ? 'H2402' : 'H2401', deliveryDate });
  const client: NbwClient = {
    calendar: async () => ({ revision: 1, holidays: [], workingDays: [] }),
    schedules: async query => {
      const shipId = (query as { shipId?: string }).shipId ?? '';
      if (mode === 'outage') throw new NbwRequestError('NB Workbench unreachable', 'network');
      if (shipId === 'ship-gone' && mode === 'gone') return { ships: [] };
      if (shipId === 'ship-gone' && mode === 'bad-gone') return { ships: [{ ...upstream('ship-gone'), dockInDate: '2026-13-01' }] };
      if (shipId === 'ship-gone' && mode === 'recovered') return { ships: [upstream('ship-gone', '2026-03-05')] };
      return { ships: [upstream(shipId)] };
    },
  };
  type Hub = Awaited<ReturnType<typeof createHub>>;
  let hub: Hub | undefined;
  let origin = '';
  const start = async (seed: boolean) => {
    hub = await createHub({ host: '127.0.0.1', nbw: client, verifier, nbwShips: { cacheMs: 0, log: () => {} } });
    if (seed) {
      hub.db.exec(await readFile('hub-server/test/fixtures/seed-test-data.sql', 'utf8'));
      for (const role of ['viewer', 'manager', 'reviewer']) hub.db.prepare('INSERT INTO project_team_reviewers VALUES(?,?)').run(project, role);
    }
    origin = `http://127.0.0.1:${hub.port}`;
  };
  const request = (url: string) => fetch(origin + url, { headers: {
    'X-Auth-Token': signer.signUser('pahub', { role: 'viewer', sub: 'viewer', username: 'viewer' }), Origin: env.PAHUB_PUBLIC_ORIGIN } });
  const snapshots = async () => {
    const response = await request(base + '/ship-schedules');
    assert.equal(response.status, 200);
    const body = await response.json();
    return Object.fromEntries(body.map((item: any) => [item.nbwShipId, item]));
  };
  try {
    await start(true);
    insertLinkedSummary(hub!.db, [{ hullNumber: 'H2401', nbwShipId: 'ship-keep' }, { hullNumber: 'H2402', nbwShipId: 'ship-gone' }]);
    let state = await snapshots();
    assert.equal(state['ship-keep'].status, 'ok');
    assert.equal(state['ship-gone'].status, 'ok');
    const validGone = state['ship-gone'];
    assert.deepEqual(validGone.ship, storedShip('ship-gone'));
    mode = 'gone';
    state = await snapshots();
    assert.equal(state['ship-keep'].status, 'ok');
    assert.deepEqual(state['ship-gone'], { ...validGone, stale: true, status: 'not_found' });
    mode = 'bad-gone';
    state = await snapshots();
    assert.equal(state['ship-keep'].status, 'ok');
    assert.deepEqual(state['ship-gone'], { ...validGone, stale: true, status: 'not_found' }, 'bad data cannot clear a confirmed deletion');
    mode = 'outage';
    state = await snapshots();
    assert.deepEqual(state['ship-gone'], { ...validGone, stale: true, status: 'not_found' });
    assert.equal(state['ship-keep'].status, 'stale');
    assert.equal(state['ship-keep'].stale, true);
    assert.deepEqual(state['ship-keep'].ship, storedShip('ship-keep'));
    // Full hub restart loses in-memory cache and state; SQLite keeps the confirmed deletion and healthy snapshot.
    await hub!.close();
    hub = undefined;
    await start(false);
    state = await snapshots();
    assert.deepEqual(state['ship-gone'], { ...validGone, stale: true, status: 'not_found' });
    assert.equal(state['ship-keep'].status, 'stale');
    assert.deepEqual(state['ship-keep'].ship, storedShip('ship-keep'));
    mode = 'recovered';
    state = await snapshots();
    assert.equal(state['ship-gone'].status, 'ok');
    assert.equal(state['ship-gone'].stale, false);
    assert.deepEqual(state['ship-gone'].ship, storedShip('ship-gone', '2026-03-05'));
    assert.equal(state['ship-keep'].status, 'ok');
    // The persisted marker was cleared: the next outage is ordinary stale for both ships.
    mode = 'outage';
    state = await snapshots();
    assert.equal(state['ship-gone'].status, 'stale');
    assert.deepEqual(state['ship-gone'].ship, storedShip('ship-gone', '2026-03-05'));
  } finally {
    try { await hub?.close(); } catch {}
    for (const [key, value] of prior) if (value === undefined) delete process.env[key]; else process.env[key] = value;
    await rm(dir, { recursive: true, force: true });
  }
});

test('interface: explicit scopes, HTTP status on errors, 401 re-grants once, 403 is logged and drops the cached token', async () => {
  const env = { NBW_SERVICE_URL: 'http://127.0.0.1:8791', KJX_CLIENT_ID: 'hub-test', KJX_CLIENT_SECRET: 'test-secret' };
  const logs: string[] = [];
  let tokens = 0;
  const answers: number[] = [];
  const client = createNbwClient(env, async (url, init) => {
    if (String(url).endsWith('/oauth/token')) {
      tokens++;
      const form = new URLSearchParams(String(init?.body));
      assert.equal(form.get('scope'), NBW_SCOPES);
      assert.equal(NBW_SCOPES, 'calendar:read ship-schedules:read');
      return Response.json({ access_token: `token-${tokens}`, expires_in: 600 });
    }
    const status = answers.shift() ?? 200;
    return status === 200 ? Response.json({ ok: new Headers(init?.headers).get('Authorization') }) : new Response('no', { status });
  }, { log: message => logs.push(message), maxBytes: 200 })!;
  // 401: the token is dropped and the request retried once with a fresh grant.
  answers.push(401);
  assert.deepEqual(await client.calendar(), { ok: 'Bearer token-2' });
  assert.equal(tokens, 2);
  assert.match(logs[0], /HTTP 401/);
  // 403: logged, not retried, error carries the status; the next call re-grants.
  answers.push(403);
  await assert.rejects(client.calendar(), (error: any) => error instanceof NbwRequestError && error.status === 403 && error.kind === 'http');
  assert.match(logs.at(-1)!, /HTTP 403.*calendar:read ship-schedules:read/);
  assert.deepEqual(await client.calendar(), { ok: 'Bearer token-3' });
  // 400 keeps its status so the route can answer 400 instead of 502.
  answers.push(400);
  await assert.rejects(client.schedules({ hull: 'x' }), (error: any) => error.status === 400);
  // 500 is an outage, not an auth problem: no extra log line.
  const before = logs.length;
  answers.push(500);
  await assert.rejects(client.calendar(), (error: any) => error.status === 500);
  assert.equal(logs.length, before);
});

test('L6: upstream bodies above the byte cap are rejected without parsing', async () => {
  const env = { NBW_SERVICE_URL: 'http://127.0.0.1:8791', KJX_CLIENT_ID: 'hub-test', KJX_CLIENT_SECRET: 'test-secret' };
  const big = JSON.stringify({ ships: Array.from({ length: 50 }, () => remote) });
  for (const declare of [true, false]) {
    const client = createNbwClient(env, async url => String(url).endsWith('/oauth/token')
      ? Response.json({ access_token: 't', expires_in: 600 })
      : new Response(declare ? big : new Blob([big]).stream(), { headers: declare ? { 'content-length': String(big.length) } : {} }),
    { maxBytes: 1000, log: () => {} })!;
    await assert.rejects(client.schedules({ hull: 'H' }), /too large/);
  }
});

test('ship search maps an upstream 400 to 400 and an outage to 502', async () => {
  let failure: Error = new NbwRequestError('NB Workbench request failed: HTTP 400', 'http', 400);
  const f = await fixture({ calendar: async () => ({ revision: 1, holidays: [], workingDays: [] }), schedules: async () => { throw failure; } });
  try {
    assert.equal((await f.request(base + '/ship-candidates?hull=H2401')).status, 400);
    failure = new NbwRequestError('NB Workbench unreachable', 'network');
    assert.equal((await f.request(base + '/ship-candidates?hull=H2401')).status, 502);
  } finally { await f.close(); }
});

test('M1: a never-synced calendar keeps project holidays for server deadlines and the save says so; L3: startup does not wait for NBW', async () => {
  let release!: () => void;
  const gate = new Promise<void>(resolve => { release = resolve; });
  const f = await fixture({ schedules: async () => ({ ships: [] }), calendar: async () => { await gate; throw new Error('offline'); } });
  try {
    // createHub resolved while the calendar request is still pending (L3).
    const { db } = f.hub;
    // Project holiday on Monday 2027-03-08; received Friday 2027-03-05, a 1-day cycle.
    db.prepare("UPDATE project_settings SET setting_value='[\"2027-03-08\"]' WHERE project_id=? AND setting_key='holidays'").run(project);
    const response = await f.request(base, 'manager', { conf: { roundACycle: 1, otherRoundsCycle: 1 }, updatedDrawings: [
      { id: 'new-m1', changes: { discipline: 'Piping', category: 'A', receivedDate: '2027-03-05', deadline: '2001-01-01' } },
    ] });
    assert.equal(response.status, 200);
    const body = await response.json();
    assert.equal(body.drawings[0].deadline, '2027-03-09');
    assert.deepEqual(body.calendarWarning, { calendarUnavailable: true, missingYears: [] });
    release();
  } finally { release(); await f.close(); }
});

test('calendar refresh never rewrites deadlines; new, single and bulk transitions use server calendar; undo restores dates', async () => {
  const today = projectDateKey(Date.now());
  const shift = (n: number) => new Date(Date.parse(today) + n * 86400000).toISOString().slice(0, 10);
  let revision = 1, unavailable = false;
  const f = await fixture({ schedules: async () => ({ ships: [] }), calendar: async () => {
    if (unavailable) throw new Error('offline');
    return { revision, holidays: [{ id: 'h', name: 'Holiday', startDate: today, endDate: shift(15) }],
      workingDays: [{ id: 'w', name: 'Make-up', date: shift(revision) }] };
  } });
  const refresh = base + '/work-calendar/refresh';
  try {
    const { db } = f.hub;
    assert.equal((await (await f.request('/api/settings')).json()).companyCalendar.revision, 1);
    const previous = db.prepare('SELECT id,review_deadline FROM drawings ORDER BY id').all();
    assert.equal((await f.request(refresh, 'viewer', {}, 'POST')).status, 403);
    revision = 2;
    assert.equal((await (await f.request(refresh, 'manager', {}, 'POST')).json()).revision, 2);
    unavailable = true;
    assert.equal((await (await f.request(refresh, 'manager', {}, 'POST')).json()).stale, true);
    assert.deepEqual(db.prepare('SELECT id,review_deadline FROM drawings ORDER BY id').all(), previous);
    assert.equal((await f.request(base, 'manager', { conf: { holidays: [today] } })).status, 422);
    const result = await f.request(base, 'manager', { conf: { roundACycle: 1, otherRoundsCycle: 1 }, updatedDrawings: [
      { id: 'dwg-004', changes: { status: 'Reviewing', reviewDeadline: '2001-01-01' } },
      { id: 'new', changes: { discipline: 'Piping', category: 'A', receivedDate: today, deadline: '2001-01-01' } },
    ] });
    const { drawings } = await result.json();
    assert.equal(projectDateKey(drawings[0].reviewDeadline), shift(2));
    assert.equal(drawings[1].deadline, shift(2));
    const batchId = randomUUID();
    const bulk = await f.request(base + '/bulk-status', 'manager', { batchId, status: 'Reviewing', rows: [{ id: 'new', rev: drawings[1].rev }] }, 'POST');
    assert.equal(projectDateKey((await bulk.json()).drawings[0].reviewDeadline), shift(2));
    const undo = await f.request(base + '/bulk-status/undo', 'manager', { batchId }, 'POST');
    assert.equal((await undo.json()).drawings[0].reviewDeadline, null);
    db.prepare("UPDATE drawings SET status='Waiting Reply' WHERE id='new'").run();
    db.prepare("INSERT INTO pcf_exports VALUES('sent',?,'new','doc',1,1,datetime('now'),'test','','exported','out.html','out.html')").run(project);
    const { storage, realtime } = f.hub.pcf;
    await storage.serial(project, 'new', () => updateBuilderReplyPapcStatus(storage, realtime, project, 'new', 'sent'));
    const reply = db.prepare("SELECT current_round,review_deadline FROM drawings WHERE id='new'").get()!;
    assert.equal(reply.current_round, 'B');
    assert.equal(projectDateKey(String(reply.review_deadline)), shift(2));
  } finally { await f.close(); }
});

test('bulk status reports calendarWarning like a save: never-synced calendar, replay keeps it, undo and covered years do not warn', async () => {
  let synced = false;
  const today = projectDateKey(Date.now());
  const year = Number(today.slice(0, 4));
  const f = await fixture({ schedules: async () => ({ ships: [] }), calendar: async () => {
    if (!synced) throw new Error('offline');
    // Entries in this and the next year cover any short cycle starting today.
    return { revision: 1, holidays: [{ id: 'h', name: 'Holiday', startDate: `${year}-01-01`, endDate: `${year}-01-01` },
      { id: 'h2', name: 'Holiday', startDate: `${year + 1}-01-01`, endDate: `${year + 1}-01-01` }], workingDays: [] };
  } });
  try {
    const saved = await f.request(base, 'manager', { conf: { roundACycle: 1, otherRoundsCycle: 1 }, updatedDrawings: [
      { id: 'bulk-a', changes: { discipline: 'Piping', category: 'A', receivedDate: today } },
      { id: 'bulk-b', changes: { discipline: 'Piping', category: 'A', receivedDate: today } },
    ] });
    assert.equal(saved.status, 200);
    const [a, b] = (await saved.json()).drawings;
    const batchId = randomUUID();
    const payload = { batchId, status: 'Reviewing', rows: [{ id: a.id, rev: a.rev }] };
    const first = await (await f.request(base + '/bulk-status', 'manager', payload, 'POST')).json();
    assert.deepEqual(first.calendarWarning, { calendarUnavailable: true, missingYears: [] });
    // A retried request (lost acknowledgement) returns the original warning.
    const replay = await (await f.request(base + '/bulk-status', 'manager', payload, 'POST')).json();
    assert.deepEqual(replay.calendarWarning, first.calendarWarning);
    // Undo restores stored deadlines and computes none.
    const undo = await (await f.request(base + '/bulk-status/undo', 'manager', { batchId }, 'POST')).json();
    assert.equal(undo.calendarWarning, undefined);
    synced = true;
    assert.equal((await f.request(base + '/work-calendar/refresh', 'manager', {}, 'POST')).status, 200);
    const covered = await (await f.request(base + '/bulk-status', 'manager', { batchId: randomUUID(), status: 'Reviewing', rows: [{ id: b.id, rev: b.rev }] }, 'POST')).json();
    assert.equal(covered.drawings.length, 1);
    assert.equal(covered.calendarWarning, undefined);
  } finally { await f.close(); }
});
