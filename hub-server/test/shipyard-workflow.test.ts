import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { createHub } from '../src/app.ts';
import { parseHTML, replaceData } from '../src/pcf-storage.ts';
import { blankContent } from '../src/pcf-model.ts';

const token = 'shipyard-test-token';
async function fixture() {
  const dir = await mkdtemp(path.join(tmpdir(), 'pahub-shipyard-'));
  const keys = ['PORT','PAHUB_DATA_DIR','PAPC_DB_PATH','PAPC_DIST_DIR','API_TOKEN','ADMIN_PASSWORD']; const old = Object.fromEntries(keys.map(k => [k, process.env[k]]));
  Object.assign(process.env, { PORT: '0', PAHUB_DATA_DIR: dir, PAPC_DB_PATH: path.join(dir, 'papc.db'), PAPC_DIST_DIR: path.join(process.cwd(), 'dist'), API_TOKEN: token, ADMIN_PASSWORD: '' });
  const hub = await createHub({ middleware: (_req, _res, next) => next() }); hub.db.exec(await readFile(path.join(process.cwd(), 'hub-server/test/fixtures/seed-test-data.sql'), 'utf8'));
  const origin = 'http://127.0.0.1:' + hub.port, auth = { Authorization: 'Bearer ' + token };
  const post = async (url: string, value: any) => { const r = await fetch(origin + url, { method: 'POST', headers: { ...auth, 'Content-Type': 'application/json' }, body: JSON.stringify(value) }); return { status: r.status, value: (r.headers.get('content-type') || '').includes('json') ? await r.json() as any : null, headers: r.headers }; };
  const get = async (url: string) => { const r = await fetch(origin + url, { headers: auth }); return { status: r.status, value: await r.json() as any }; };
  const data = async (base: string) => { const r = await get(base + 'data'); assert.equal(r.status, 200, JSON.stringify(r.value).slice(0, 300)); return r.value as any; };
  // A drawing with a PCF holding `owners` comments, each with an Owner note.
  const record = async (drawingId: string, owners = 1) => {
    const base = `/api/pcf/proj-test-001/${drawingId}/`;
    assert.equal((await post(base + 'create', {})).status, 200);
    const live = await data(base), ids = Array.from({ length: owners }, () => ({ commentId: randomUUID(), roundId: randomUUID() }));
    const ops = ids.flatMap(x => [{ type: 'comment.add', id: x.commentId, roundIdNew: x.roundId }, { type: 'content.set', commentId: x.commentId, roundId: x.roundId, side: 'owner', baseRev: 0, value: { ...blankContent(), text: 'Owner note' } }]);
    assert.equal((await post(base + 'ops', { clientId: 'fixture', clientName: 'test', baseRev: live.rev, batchId: randomUUID(), ops })).status, 200);
    return { drawingId, base, ids };
  };
  const exportOf = async (item: { base: string }, body: any = {}) => {
    const exported = await post(item.base + 'exports', body); assert.equal(exported.status, 200);
    const html = await (await fetch(origin + item.base + 'exports/' + exported.value.exportId + '/download', { headers: auth })).text();
    return { exported: exported.value, html };
  };
  const answer = (html: string, texts: Record<number, string>) => {
    const returned = parseHTML(html);
    for (const [index, text] of Object.entries(texts)) returned.comments[Number(index)].rounds[0].reply = { ...blankContent(), text, html: text };
    return replaceData(html, returned);
  };
  const upload = async (files: Array<{ name: string; body: string }>) => {
    const form = new FormData(); for (const file of files) form.append('files', new Blob([file.body]), file.name);
    const r = await fetch(origin + '/api/projects/proj-test-001/builder-replies/preview', { method: 'POST', headers: auth, body: form });
    return { status: r.status, value: await r.json() as any };
  };
  const cleanup = async () => { await hub.close(); for (const [k, v] of Object.entries(old)) v === undefined ? delete process.env[k] : process.env[k] = v as string; };
  return { hub, origin, auth, post, get, data, record, exportOf, answer, upload, cleanup };
}
const status = (f: Awaited<ReturnType<typeof fixture>>, id: string) => (f.hub.db.prepare('SELECT status FROM drawings WHERE id=?').get(id) as any).status;

test('single Builder export can set Waiting Reply: only Reviewing moves, tracker checks clear, others untouched', async () => {
  const f = await fixture(); try {
    const reviewing = await f.record('dwg-001'), approved = await f.record('dwg-002'), plain = await f.record('dwg-003');
    f.hub.db.prepare("UPDATE drawings SET status='Reviewing' WHERE id='dwg-001'").run();
    f.hub.db.prepare("UPDATE drawings SET status='Approved' WHERE id='dwg-002'").run();
    f.hub.db.prepare("UPDATE drawings SET status='Reviewing' WHERE id='dwg-003'").run();
    f.hub.db.prepare("INSERT OR REPLACE INTO review_tracker(project_id,drawing_id,reviewer_id,done,done_at) VALUES('proj-test-001','dwg-001','r1',1,'2026-01-01T00:00:00Z')").run();

    const moved = await f.post(reviewing.base + 'exports', { markWaitingReply: true });
    assert.equal(moved.status, 200); assert.equal(moved.value.drawingStatus, 'Waiting Reply'); assert.equal(status(f, 'dwg-001'), 'Waiting Reply');
    assert.equal((f.hub.db.prepare("SELECT done FROM review_tracker WHERE drawing_id='dwg-001' AND reviewer_id='r1'").get() as any).done, 0);
    assert.equal(f.hub.db.prepare("SELECT COUNT(*) AS n FROM audit_log WHERE action='STATUS' AND detail LIKE '%Builder export%'").get()?.n, 1);

    const kept = await f.post(approved.base + 'exports', { markWaitingReply: true });
    assert.equal(kept.status, 200); assert.match(kept.value.drawingStatus, /^status unchanged \(Approved\)$/); assert.equal(status(f, 'dwg-002'), 'Approved');

    const exportOnly = await f.post(plain.base + 'exports', {});
    assert.equal(exportOnly.status, 200); assert.equal(exportOnly.value.drawingStatus, undefined); assert.equal(status(f, 'dwg-003'), 'Reviewing', 'the default export still leaves the status alone');

    const complete = await f.post(plain.base + 'exports', { mode: 'complete', markWaitingReply: true });
    assert.equal(complete.status, 400); assert.equal(status(f, 'dwg-003'), 'Reviewing');
  } finally { await f.cleanup(); }
});

test('waiting list shows days since the open export; Send All history can be downloaded again with its batch id', async () => {
  const f = await fixture(); try {
    const a = await f.record('dwg-001'), b = await f.record('dwg-002');
    await f.exportOf(a);
    const old = new Date(Date.now() - 10 * 86400000 - 3600000).toISOString();
    f.hub.db.prepare("UPDATE pcf_exports SET exported_at=? WHERE drawing_id='dwg-001'").run(old);
    f.hub.db.prepare("UPDATE drawings SET status='Waiting Reply' WHERE id IN ('dwg-001','dwg-002')").run();
    const pendingResponse = await f.get('/api/pcf/proj-test-001/exports/pending'); assert.equal(pendingResponse.status, 200, JSON.stringify(pendingResponse.value)); const waiting = pendingResponse.value as any[];
    const first = waiting.find(x => x.drawingId === 'dwg-001'), second = waiting.find(x => x.drawingId === 'dwg-002');
    assert.equal(first.daysWaiting, 10); assert.equal(first.exportedAt, old);
    assert.equal(second.daysWaiting, null, 'no export on record');
    assert.equal(waiting[0].drawingId, 'dwg-001', 'oldest export first');
    f.hub.db.prepare("UPDATE drawings SET status='Reviewing' WHERE id='dwg-001'").run();
    assert.equal(((await f.get('/api/pcf/proj-test-001/exports/pending')).value as any[]).some(x => x.drawingId === 'dwg-001'), false);

    const batchId = randomUUID(), drawingIds = ['dwg-001', 'dwg-002'];
    const sent = await f.post('/api/pcf/proj-test-001/exports/batch', { drawingIds, batchId });
    assert.equal(sent.status, 200);
    const history = (await f.get('/api/pcf/proj-test-001/exports/batches')).value as any[];
    assert.equal(history.length, 1); assert.equal(history[0].batchId, batchId); assert.deepEqual(history[0].drawingIds, drawingIds);
    assert.equal(history[0].exported, 2); assert.equal(history[0].skipped, 0); assert.ok(history[0].createdAt);
    const again = await f.post('/api/pcf/proj-test-001/exports/batch', { drawingIds: history[0].drawingIds, batchId: history[0].batchId });
    assert.equal(again.status, 200); assert.equal(again.headers.get('content-disposition'), sent.headers.get('content-disposition'));
    assert.equal(((await f.get('/api/pcf/proj-test-001/exports/batches')).value as any[]).length, 1, 'a re-download does not add a history row');
  } finally { await f.cleanup(); }
});

test('import lists open comments without a reply and records the reply date once', async () => {
  const f = await fixture(); try {
    const item = await f.record('dwg-001', 2), other = await f.record('dwg-002');
    f.hub.db.prepare("UPDATE drawings SET status='Waiting Reply' WHERE id IN ('dwg-001','dwg-002')").run();
    const { html } = await f.exportOf(item), { html: otherHtml } = await f.exportOf(other);
    // A reply date typed by hand before the import must survive it.
    const live = await f.data(other.base);
    assert.equal((await f.post(other.base + 'ops', { clientId: 'fixture', baseRev: live.rev, batchId: randomUUID(), ops: [{ type: 'roundRegister.set', round: 1, baseRev: 0, value: { replyDate: '2020-01-02' } }] })).status, 200);

    const set = await f.upload([{ name: 'a.html', body: f.answer(html, { 0: 'first answered' }) }, { name: 'b.html', body: f.answer(otherHtml, { 0: 'answered' }) }]);
    assert.equal(set.status, 200);
    const rowA = set.value.files.find((x: any) => x.drawingId === 'dwg-001'), rowB = set.value.files.find((x: any) => x.drawingId === 'dwg-002');
    assert.equal(rowA.category, 'clean'); assert.deepEqual(rowA.noReply, [2], 'comment 2 still has no reply');
    assert.deepEqual(rowB.noReply, []);

    const applied = await f.post(`/api/projects/proj-test-001/builder-replies/${set.value.importSetId}/apply`, { fileIds: [rowA.id, rowB.id], batchId: randomUUID() });
    assert.equal(applied.status, 200); assert.deepEqual(applied.value.results.map((x: any) => x.category), ['applied', 'applied']);
    const today = new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Shanghai', year: 'numeric', month: '2-digit', day: '2-digit' }).format(new Date());
    const registerA = (await f.data(item.base)).data.roundRegister.find((x: any) => x.round === 1), registerB = (await f.data(other.base)).data.roundRegister.find((x: any) => x.round === 1);
    assert.equal(registerA.replyDate, today);
    assert.equal(registerB.replyDate, '2020-01-02', 'an existing reply date is never overwritten');
  } finally { await f.cleanup(); }
});
