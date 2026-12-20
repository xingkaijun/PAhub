import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
import { createHub } from '../src/app.ts';
import { createKjxTestSigner, createKjxVerifier } from '../src/kjx-auth-client.ts';
import { createNbwClient, type NbwClient } from '../src/nbw-client.ts';
import { projectDateKey } from '../../lib/deadline.ts';
import { updateBuilderReplyPapcStatus } from '../src/pcf-builder-replies.ts';

const project = 'proj-test-001', base = '/api/projects/' + project;
const remote = { shipId: 'ship-1', hullNumber: 'H2401', startDate: '2026-01-01', dockInDate: '2026-02-01',
  dockOutDate: '2026-03-01', trialDate: '2026-03-02', deliveryDate: '2026-03-04', contractDeliveryDate: '2026-03-07' };
const manual = { hullNumber: 'H-2401', contractDelivery: '2026-04-18' };
const linked = { ships: [{ ...manual, nbwShipId: remote.shipId }] };

async function fixture(nbw: NbwClient) {
  const dir = await mkdtemp(join(tmpdir(), 'pahub-nbw-test-'));
  const env = { PORT: '0', AUTH_MODE: 'kjx', PAHUB_DATA_DIR: dir, PAPC_DB_PATH: join(dir, 'papc.db'),
    PAHUB_PUBLIC_ORIGIN: 'https://hub.test', KJX_PUBLIC_URL: 'https://auth.test', PCF_GRANT_SECRET: '' };
  const prior = Object.entries(env).map(([key]) => [key, process.env[key]] as const);
  Object.assign(process.env, env);
  delete process.env.PCF_GRANT_SECRET;
  const signer = createKjxTestSigner();
  const verifier = createKjxVerifier({ issuer: 'https://auth.kjxing.com', audience: 'pahub', jwksUrl: 'http://test/keys', fetch: signer.fetch });
  const hub = await createHub({ host: '127.0.0.1', nbw, verifier });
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
  try {
    assert.equal((await f.request(candidates, 'reviewer')).status, 403);
    assert.equal((await f.request(candidates, 'manager', undefined, 'GET', 'outsider')).status, 403);
    assert.equal((await f.patch(linked, null, 'viewer')).status, 403);
    assert.equal((await f.patch(linked)).status, 422);
    assert.deepEqual(await snapshots(), []);
    assert.deepEqual(queries, []);
    ships = [remote, { ...remote, hullNumber: 'h-2401', shipId: 'duplicate' }];
    assert.equal((await (await f.request(candidates)).json()).length, 2);
    assert.equal((await f.patch(linked)).status, 422);
    ships = [remote, { ...remote, shipId: 'other', trialDate: '' }];
    const found = await (await f.request(candidates)).json();
    assert.equal(found[0].seaTrial, remote.trialDate);
    assert.equal((await f.patch(linked, null, 'admin')).status, 422);
    assert.equal((await f.patch(linked)).status, 200);
    assert.equal((await f.patch({ ships: [{ ...linked.ships[0], delivery: '2026-05-01' }] }, linked)).status, 400);
    assert.equal((await f.patch({ ships: [] }, null)).status, 409);
    offline = true;
    const cached = (await snapshots())[0];
    assert.equal(cached.stale, true);
    assert.deepEqual(cached.ship, found[0]);
    offline = false;
    ships = [{ ...remote, hullNumber: 'H9999', trialDate: '', contractDeliveryDate: '' }];
    const fresh = (await snapshots())[0];
    assert.equal(fresh.stale, false);
    assert.deepEqual(fresh.ship, { ...found[0], hullNumber: 'H9999', seaTrial: '', contractDelivery: '' });
    for (const broken of [[], [{ ...remote, shipId: 'recreated' }], [{ ...remote, dockOutDate: '2026-02-30' }]]) {
      ships = broken;
      const item = (await snapshots())[0];
      assert.deepEqual(item, { ...fresh, stale: true });
      assert.deepEqual(queries.at(-1), { shipId: 'ship-1' });
    }
    const unlinked = await f.patch({ ships: [manual] }, linked);
    assert.deepEqual((await unlinked.json()).conf.projectSummary.ships, [manual]);
    assert.deepEqual(await snapshots(), []);
    assert.equal(f.hub.db.prepare('SELECT COUNT(*) AS n FROM nbw_ship_snapshots').get()?.n, 0);
    assert.deepEqual(f.hub.db.prepare("SELECT action FROM audit_log WHERE action LIKE 'NBW_SHIP_%' ORDER BY rowid").all().map(r => r.action), ['NBW_SHIP_LINK', 'NBW_SHIP_UNLINK']);
  } finally { await f.close(); }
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
