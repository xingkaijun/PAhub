import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, writeFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { createHub } from '../src/app.ts';
import { createKjxTestSigner, createKjxVerifier } from '../src/kjx-auth-client.ts';
import { PcfStorage } from '../src/pcf-storage.ts';
import { blankContent, type PcfData } from '../src/pcf-model.ts';
import { ProjectComments, searchSnippet } from '../src/comments-register.ts';
import { parseSearchTerms, SearchGate } from '../src/search-routes.ts';
import type { CommentSearchResponse } from '../../types/search.ts';

const A = 'search-a', B = 'search-b', C = 'search-c';
const content = (text = '') => ({ ...blankContent(), text, html: text, images: [] });
const round = (number: number, owner: string, reply = '', updatedAt = '2026-01-0' + number + 'T00:00:00.000Z') =>
  ({ id: randomUUID(), number, initiator: 'Reviewer Wang', responder: 'Builder Li', owner: content(owner), reply: content(reply), createdAt: updatedAt, updatedAt });
const comment = (rounds: any[], overrides: Record<string, any> = {}) =>
  ({ id: randomUUID(), number: 1, page: '', tags: [], status: 'open', createdAt: '2026-01-01T00:00:00.000Z', updatedAt: rounds.at(-1).updatedAt, rounds, ...overrides });
const documentData = (comments: any[], tombstones: any[] = []): PcfData => ({
  schemaVersion: '1.0', appVersion: '2.6', documentId: randomUUID(), updatedAt: new Date().toISOString(),
  project: { name: 'Search test', planNo: 'S-001', planTitle: 'Search drawing', currentRound: 1, revision: 'A', approval: 'Under review' },
  comments: comments.map((c, i) => ({ ...c, number: i + 1 })), nextCommentNumber: comments.length + 1,
  deleted: [], circulation: [], approvalHistory: [], settings: { fontSize: 15, autoSaveSeconds: 60 }, roundRegister: [],
  hub: { rev: 1, entities: {}, tombstones, lastChange: { clientId: 'fixture', clientName: 'fixture', ip: '127.0.0.1', ops: [] } },
});

async function fixture(mode: 'kjx' | 'legacy' = 'kjx') {
  const keys = ['PORT', 'AUTH_MODE', 'PAHUB_DATA_DIR', 'PAPC_DB_PATH', 'API_TOKEN', 'ADMIN_PASSWORD', 'PAHUB_BASIC_AUTH', 'PCF_GRANT_SECRET'];
  const prior = Object.fromEntries(keys.map(key => [key, process.env[key]]));
  const dir = await mkdtemp(path.join(tmpdir(), 'pahub-global-search-'));
  Object.assign(process.env, { PORT: '0', AUTH_MODE: mode, PAHUB_DATA_DIR: dir, PAPC_DB_PATH: path.join(dir, 'papc.db'), API_TOKEN: '', ADMIN_PASSWORD: '', PAHUB_BASIC_AUTH: '' });
  delete process.env.PCF_GRANT_SECRET;
  const signer = createKjxTestSigner();
  const hub = await createHub({ host: '127.0.0.1', verifier: createKjxVerifier({ jwksUrl: 'http://test', issuer: 'https://auth.kjxing.com', audience: 'pahub', fetch: signer.fetch }) });
  const db = hub.db, storage = new PcfStorage(db, dir);
  for (const [id, name] of [[A, 'Alpha Vessel'], [B, 'Bravo Vessel'], [C, 'Charlie Secret']]) db.prepare('INSERT INTO projects(id,name) VALUES(?,?)').run(id, name);
  const drawing = async (p: string, id: string, no: string, data: PcfData) => {
    db.prepare('INSERT INTO drawings(id,project_id,drawing_no,title,discipline,status,current_round) VALUES (?,?,?,?,?,?,?)').run(id, p, no, 'Title ' + no, 'Hull', 'Under Review', 'A');
    const file = storage.file(p, id); await mkdir(path.dirname(file), { recursive: true }); await writeFile(file, JSON.stringify(data)); storage.load(p, id);
  };
  const member = (p: string, user: string) => db.prepare('INSERT OR IGNORE INTO project_team_reviewers VALUES(?,?)').run(p, user);
  const request = (url: string, role = 'reviewer', id = role) => fetch('http://127.0.0.1:' + hub.port + url, {
    headers: { 'X-Auth-Token': signer.signUser('pahub', { sub: id, username: id, name: 'Name ' + id, role }), Origin: 'https://pahub.kjxing.com' },
  });
  const search = async (q: string, project: string, scope = 'current', role = 'reviewer') => {
    const response = await request('/api/search/comments?' + new URLSearchParams({ q, project, scope }), role);
    assert.equal(response.status, 200, await response.clone().text());
    return await response.json() as CommentSearchResponse;
  };
  const brokenDrawing = async (p: string, id: string, no: string) => {
    db.prepare('INSERT INTO drawings(id,project_id,drawing_no,title,discipline,status,current_round) VALUES (?,?,?,?,?,?,?)').run(id, p, no, 'Title ' + no, 'Hull', 'Under Review', 'A');
    const file = storage.file(p, id);
    await mkdir(path.dirname(file), { recursive: true });
    await writeFile(file, '{"schemaVersion":"1.0","comments":');
  };
  return { hub, db, dir, storage, signer, drawing, brokenDrawing, member, request, search, close: async () => {
    await hub.close(); await rm(dir, { recursive: true, force: true });
    for (const [key, value] of Object.entries(prior)) if (value === undefined) delete process.env[key]; else process.env[key] = value;
  } };
}

test('global search: current scope, all accessible projects, AND terms, earlier rounds and snippets', async () => {
  const f = await fixture();
  try {
    const deleted = comment([round(1, 'Ballast pump deleted comment')]);
    await f.drawing(A, 'a1', 'A-100', documentData([
      comment([round(1, 'Check the ballast pump foundation bolts'), round(2, 'Second round: please revise', 'Builder revised the PUMP seat', '2026-01-05T00:00:00.000Z')]),
      comment([round(1, 'Hatch cover drainage')]),
      deleted,
    ], [{ type: 'comment', id: deleted.id }]));
    await f.drawing(B, 'b1', 'B-200', documentData([comment([round(1, 'Ballast pump capacity calculation missing')])]));
    await f.drawing(C, 'c1', 'C-300', documentData([comment([round(1, 'Ballast pump in a project the reviewer cannot open')])]));
    f.member(A, 'reviewer'); f.member(B, 'reviewer');

    const current = await f.search('ballast pump', A);
    assert.equal(current.scope, 'current');
    assert.equal(current.searchedProjects, 1);
    assert.deepEqual(current.projects.map(p => [p.projectId, p.current, p.total]), [[A, true, 1]]);
    const hit = current.projects[0].results[0];
    assert.equal(hit.drawingNo, 'A-100');
    assert.equal(hit.round, 2);
    // Latest round has no "ballast"; the snippet falls back to the earliest round where it matches.
    assert.equal(hit.field, 'owner');
    assert.match(hit.snippet, /ballast pump foundation/i);

    // Every term must match; one term alone in another comment is not enough.
    assert.equal((await f.search('ballast hatch', A)).projects.length, 0);
    assert.equal((await f.search('HATCH   drainage', A)).projects[0].total, 1);
    // Builder reply text in any round is searchable.
    const reply = await f.search('pump seat', A);
    assert.equal(reply.projects[0].results[0].field, 'reply');
    // Drawing number matches every comment of that drawing.
    assert.equal((await f.search('a-100', A)).projects[0].total, 2);

    const all = await f.search('ballast pump', A, 'all');
    assert.equal(all.searchedProjects, 2);
    assert.deepEqual(all.projects.map(p => [p.projectId, p.projectName, p.current]), [[A, 'Alpha Vessel', true], [B, 'Bravo Vessel', false]]);
    assert.doesNotMatch(JSON.stringify(all), /Charlie|search-c|cannot open/);

    // From B, B stays first and A follows.
    assert.deepEqual((await f.search('ballast pump', B, 'all')).projects.map(p => p.projectId), [B, A]);
    // Administrators search every project.
    const admin = await f.search('ballast pump', A, 'all', 'admin');
    assert.deepEqual(admin.projects.map(p => p.projectId), [A, B, C]);
  } finally { await f.close(); }
});

test('global search: unreadable PCFs yield partialProjects without dropping usable matches', async () => {
  const f = await fixture();
  try {
    await f.drawing(A, 'a1', 'A-100', documentData([comment([round(1, 'Ballast pump location sketch')])]));
    await f.drawing(A, 'a2', 'A-200', documentData([]));
    await f.brokenDrawing(A, 'a-broken', 'A-300');
    f.db.prepare('INSERT INTO drawings(id,project_id) VALUES (?,?)').run('a-no-pcf', A);
    await f.drawing(B, 'b1', 'B-100', documentData([]));
    await f.brokenDrawing(B, 'b-broken', 'B-200');
    f.member(A, 'reviewer'); f.member(B, 'reviewer');

    const current = await f.search('ballast pump', A);
    assert.deepEqual(current.projects.map(p => [p.projectId, p.total]), [[A, 1]]);
    assert.deepEqual(current.partialProjects, [{ projectId: A, projectName: 'Alpha Vessel', unreadablePcfDrawings: 1 }]);
    assert.deepEqual(current.failedProjects, []);

    const all = await f.search('ballast pump', A, 'all');
    assert.equal(all.searchedProjects, 2);
    // The matching project stays in `projects`; B has zero matches but still reports its broken PCF.
    assert.deepEqual(all.projects.map(p => [p.projectId, p.projectName, p.total]), [[A, 'Alpha Vessel', 1]]);
    assert.deepEqual(all.partialProjects, [
      { projectId: A, projectName: 'Alpha Vessel', unreadablePcfDrawings: 1 },
      { projectId: B, projectName: 'Bravo Vessel', unreadablePcfDrawings: 1 },
    ]);

    // Clean projects omit the optional field entirely.
    await f.drawing(C, 'c1', 'C-100', documentData([comment([round(1, 'Ballast pump capacity')])]));
    f.member(C, 'reviewer');
    const clean = await f.search('ballast pump', C);
    assert.equal(clean.projects[0].total, 1);
    assert.equal('partialProjects' in clean, false);
  } finally { await f.close(); }
});

test('global search: rejects non-member, unknown and invalid requests without leaking data', async () => {
  const f = await fixture();
  try {
    await f.drawing(C, 'c1', 'C-300', documentData([comment([round(1, 'Secret ballast pump')])]));
    f.member(A, 'reviewer');
    for (const project of [C, 'does-not-exist']) {
      const response = await f.request('/api/search/comments?q=ballast&project=' + project);
      assert.equal(response.status, 403, project);
      assert.doesNotMatch(await response.text(), /Secret|Charlie/);
    }
    const status = async (query: string) => (await f.request('/api/search/comments?' + query)).status;
    assert.equal(await status('q=b&project=' + A), 400);
    assert.equal(await status('q=ballast'), 400);
    assert.equal(await status('q=ballast&project=' + A + '&scope=everything'), 400);
    assert.equal(await status('q=' + 'x'.repeat(201) + '&project=' + A), 400);
    assert.equal(await status('q=a1 b2 c3 d4 e5 f6 g7 h8 i9&project=' + A), 400);
    assert.equal(await status('q=ballast&project=' + A), 200);
  } finally { await f.close(); }
});

test('global search: legacy mode does not expose the endpoint', async () => {
  const f = await fixture('legacy');
  try {
    assert.equal((await f.request('/api/search/comments?q=ballast&project=' + A)).status, 404);
  } finally { await f.close(); }
});

test('global search: term parsing and snippets', () => {
  assert.deepEqual(parseSearchTerms('  Pump  pump SEAT '), { query: 'Pump pump SEAT', terms: ['pump', 'seat'] });
  assert.equal(typeof parseSearchTerms('x'), 'string');
  assert.equal(searchSnippet('nothing here', ['pump']), undefined);
  assert.equal(searchSnippet('short pump text', ['pump']), 'short pump text');
  const long = 'a'.repeat(300) + ' PUMP ' + 'b'.repeat(300);
  const excerpt = searchSnippet(long, ['pump'])!;
  assert.match(excerpt, /^….*PUMP.*…$/);
  assert.ok(excerpt.length <= 222);
});

test('global search: snippet comes from the matching middle round', async () => {
  const f = await fixture();
  try {
    await f.drawing(A, 'a1', 'A-100', documentData([
      comment([round(1, 'First round general remark'), round(2, 'Middle round: Sea chest grating bars too thin', 'Agreed, grating revised'), round(3, 'Final round closing note')]),
    ]));
    f.member(A, 'reviewer');
    const hit = (await f.search('grating thin', A)).projects[0].results[0];
    assert.equal(hit.round, 3);
    assert.equal(hit.field, 'owner');
    assert.equal(hit.snippetRound, 2);
    assert.match(hit.snippet, /Sea chest grating bars too thin/);
    const reply = (await f.search('grating revised', A)).projects[0].results[0];
    assert.deepEqual([reply.field, reply.snippetRound], ['reply', 2]);
    // Match only in names: fallback text, field "other", no round.
    const other = (await f.search('builder li', A)).projects[0].results[0];
    assert.equal(other.field, 'other');
    assert.equal(other.snippetRound, undefined);
    // The Comments register does not expose the search-only round texts.
    const register = await (await f.request('/api/projects/' + A + '/comments', 'admin')).json();
    assert.equal('roundTexts' in register.comments[0], false);
  } finally { await f.close(); }
});

test('global search: other-project search does not evict or reorder register caches', async () => {
  const f = await fixture();
  try {
    const ids = Array.from({ length: 8 }, (_, i) => 'cache-' + i);
    for (const [i, id] of ids.entries()) {
      f.db.prepare('INSERT INTO projects(id,name) VALUES(?,?)').run(id, 'Cache ' + i);
      await f.drawing(id, id + '-d', 'K-' + i, documentData([comment([round(1, 'Ballast pump note ' + i)])]));
    }
    const comments = new ProjectComments(f.storage);
    const hot = await comments.query(ids[0]);
    await comments.query(ids[1]);
    const before = comments.cacheStats();
    assert.deepEqual(before.projects, [ids[0], ids[1]]);
    for (const id of ids.slice(2)) assert.equal((await comments.search(id, ['ballast'], 10, { shared: false })).total, 1);
    const after = comments.cacheStats();
    assert.deepEqual(after.projects, before.projects);
    assert.deepEqual(after.files, before.files);
    assert.equal(after.searchFiles, 6);
    // The register snapshot survived: the same result object comes back without re-parsing.
    assert.equal(await comments.query(ids[0]), hot);
    // A repeated cross-project search reuses its own parse cache, and reuses register entries when present.
    for (const id of ids) await comments.search(id, ['ballast'], 10, { shared: false });
    assert.equal(comments.cacheStats().parsedTotal, after.parsedTotal);
    // An aborted signal stops a non-shared load.
    const controller = new AbortController(); controller.abort();
    await assert.rejects(comments.search(ids[5], ['ballast'], 10, { shared: false, signal: controller.signal }), { name: 'AbortError' });
    // Opening a project in the register promotes its search entry instead of parsing again.
    await comments.query(ids[4]);
    assert.equal(comments.cacheStats().parsedTotal, after.parsedTotal);
    assert.equal(comments.cacheStats().searchFiles, 5);

    // Through the route, scope=all still searches every project for an admin.
    const all = await f.search('ballast pump', ids[0], 'all', 'admin');
    assert.equal(all.searchedProjects, 11);
    assert.equal(all.projects.length, 8);
  } finally { await f.close(); }
});

test('global search: scope=all concurrency gate', async () => {
  const gate = new SearchGate(2);
  const first = gate.acquire('u1')!;
  // A newer search by the same user supersedes the old one and takes its place.
  const second = gate.acquire('u1')!;
  assert.equal(first.signal.aborted, true);
  assert.equal(second.signal.aborted, false);
  assert.equal(gate.size, 1);
  first.release(); // A superseded request releasing late must not free the newer slot.
  assert.equal(gate.size, 1);
  const other = gate.acquire('u2')!;
  assert.ok(other);
  // Global cap: a third user waits.
  assert.equal(gate.acquire('u3'), undefined);
  other.release();
  const third = gate.acquire('u3')!;
  assert.ok(third);
  second.release(); third.release();
  assert.equal(gate.size, 0);
});

test('global search: scope=all route releases its slot after each search', async () => {
  const f = await fixture();
  try {
    await f.drawing(A, 'a1', 'A-100', documentData([comment([round(1, 'Ballast pump')])]));
    f.member(A, 'reviewer'); f.member(B, 'reviewer');
    // Sequential searches by one user never block each other.
    for (let i = 0; i < 4; i++) assert.equal((await f.search('ballast', A, 'all')).projects.length, 1);
  } finally { await f.close(); }
});

test('global search: shared current-project search yields and aborts mid-parse when signaled', async () => {
  const f = await fixture();
  try {
    for (let i = 0; i < 70; i++) {
      await f.drawing(A, 'd-' + i, 'A-' + i, documentData([comment([round(1, 'Ballast pump ' + i)])]));
    }
    const comments = new ProjectComments(f.storage);
    const preAborted = new AbortController();
    preAborted.abort();
    await assert.rejects(comments.search(A, ['ballast'], 10, { shared: true, signal: preAborted.signal }), { name: 'AbortError' });
    assert.equal(comments.cacheStats().parsedTotal, 0);

    const controller = new AbortController();
    let timer: ReturnType<typeof setImmediate> | undefined;
    const abortOnceParsingYields = () => {
      if (comments.cacheStats().parsedTotal > 0) controller.abort();
      else timer = setImmediate(abortOnceParsingYields);
    };
    timer = setImmediate(abortOnceParsingYields);
    try {
      await assert.rejects(comments.search(A, ['ballast'], 10, { shared: true, signal: controller.signal }), { name: 'AbortError' });
    } finally {
      if (timer) clearImmediate(timer);
    }
    assert.equal(comments.cacheStats().parsedTotal, 64);
    assert.deepEqual(comments.cacheStats().projects, []);
  } finally { await f.close(); }
});

test('global search: client-aborted request returns 499 instead of truncated 200', async () => {
  const f = await fixture();
  try {
    await f.drawing(A, 'a1', 'A-100', documentData([comment([round(1, 'Ballast pump')])]));
    f.member(A, 'reviewer');
    const controller = new AbortController();
    controller.abort();
    const response = await f.hub.router.handle(new Request('http://127.0.0.1:' + f.hub.port + '/api/search/comments?q=ballast&project=' + A, {
      headers: {
        'X-Auth-Token': f.signer.signUser('pahub', { sub: 'reviewer', username: 'reviewer', name: 'Name reviewer', role: 'reviewer' }),
        Origin: 'https://pahub.kjxing.com',
      },
      signal: controller.signal,
    }));
    assert.equal(response.status, 499);
    assert.deepEqual(await response.json(), { error: 'Search aborted' });
  } finally { await f.close(); }
});
