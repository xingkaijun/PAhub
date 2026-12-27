import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { JSDOM, VirtualConsole } from 'jsdom';
import { IDBFactory } from 'fake-indexeddb';
import { createHub } from '../src/app.ts';
import { parseHTML, replaceData } from '../src/pcf-storage.ts';
import { blankContent } from '../src/pcf-model.ts';

// Shipyard additions: new comments and follow-up rounds raised inside the offline Builder file.
const content = (text: string) => ({ ...blankContent(), text, html: text });
const token = 'additions-token';

async function fixture() {
  const dir = await mkdtemp(path.join(tmpdir(), 'pahub-additions-'));
  const keys = ['PORT','PAHUB_DATA_DIR','PAPC_DB_PATH','PAPC_DIST_DIR','API_TOKEN','ADMIN_PASSWORD']; const old = Object.fromEntries(keys.map(k => [k, process.env[k]]));
  Object.assign(process.env, { PORT: '0', PAHUB_DATA_DIR: dir, PAPC_DB_PATH: path.join(dir, 'papc.db'), PAPC_DIST_DIR: path.join(process.cwd(), 'dist'), API_TOKEN: token, ADMIN_PASSWORD: 'additions-admin' });
  const hub = await createHub({ middleware: (_req, _res, next) => next() }); hub.db.exec(await readFile(path.join(process.cwd(), 'hub-server/test/fixtures/seed-test-data.sql'), 'utf8'));
  const origin = 'http://127.0.0.1:' + hub.port, auth = { Authorization: 'Bearer ' + token };
  const session = await fetch(origin + '/api/session', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ password: 'additions-admin' }) });
  const admin = { ...auth, Cookie: (session.headers.get('set-cookie') || '').split(';')[0] };
  const drawingId = 'dwg-005', base = `/api/pcf/proj-test-001/${drawingId}/`;
  const post = async (url: string, value: any) => { const r = await fetch(origin + url, { method: 'POST', headers: { ...admin, 'Content-Type': 'application/json' }, body: JSON.stringify(value) }); return { status: r.status, value: await r.json() as any }; };
  const live = async () => (await (await fetch(origin + base + 'data', { headers: admin })).json()) as any;
  const ops = async (operations: any[]) => { const r = await post(base + 'ops', { clientId: 'owner', clientName: 'Owner', baseRev: (await live()).rev, batchId: randomUUID(), ops: operations }); assert.equal(r.status, 200, JSON.stringify(r.value)); assert.deepEqual(r.value.conflicts, []); return r.value; };
  const exportFile = async () => {
    const record = (await post(base + 'exports', {})).value;
    return { exportId: record.exportId as string, html: await (await fetch(origin + base + 'exports/' + record.exportId + '/download', { headers: admin })).text() };
  };
  const drawing = () => hub.db.prepare('SELECT status,current_round,manual_comments_count AS total,manual_open_comments_count AS open FROM drawings WHERE id=?').get(drawingId) as any;
  const setStatus = (status: string) => hub.db.prepare('UPDATE drawings SET status=? WHERE id=?').run(status, drawingId);
  const bulk = async (html: string) => {
    const form = new FormData(); form.append('files', new Blob([html]), 'reply.html');
    const set = await (await fetch(origin + '/api/projects/proj-test-001/builder-replies/preview', { method: 'POST', headers: admin, body: form })).json() as any;
    const row = set.files[0];
    const results = ['clean','owner-tampered'].includes(row.category) ? (await post(`/api/projects/proj-test-001/builder-replies/${set.importSetId}/apply`, { fileIds: [row.id], batchId: randomUUID() })).value.results : [];
    return { row, result: results[0] };
  };
  const single = async (html: string, choices: Record<string, any> = {}) => {
    const preview = (await post(base + 'imports', { step: 'preview', html })).value;
    return post(base + 'imports', { step: 'apply', clientId: 'importer', html, previewToken: preview.previewToken, batchId: randomUUID(), choices });
  };
  const preview = async (html: string) => (await post(base + 'imports', { step: 'preview', html })).value;
  assert.equal((await post(base + 'create', {})).status, 200);
  await ops([{ type: 'comment.add', id: 'c1', roundIdNew: 'r1' }, { type: 'comment.add', id: 'c2', roundIdNew: 'r2' }]);
  await ops(['1','2'].map(i => ({ type: 'content.set', commentId: 'c' + i, roundId: 'r' + i, side: 'owner', baseRev: 0, value: content('Owner ' + i) })));
  const cleanup = async () => { await hub.close(); for (const [k,v] of Object.entries(old)) v === undefined ? delete process.env[k] : process.env[k] = v as string; };
  return { hub, post, live, ops, exportFile, drawing, setStatus, bulk, single, preview, cleanup };
}

async function offline(html: string, idb = new IDBFactory()) {
  const errors: any[] = [], virtualConsole = new VirtualConsole(); virtualConsole.on('jsdomError', e => errors.push(e));
  const dom = new JSDOM(html, { url: 'file:///PCF.html', runScripts: 'dangerously', pretendToBeVisual: true, virtualConsole, beforeParse(w) {
    (w as any).structuredClone = structuredClone; (w as any).Blob = Blob; (w as any).indexedDB = idb;
    (w as any).ResizeObserver = class { observe() {} disconnect() {} };
    w.HTMLElement.prototype.scrollIntoView = () => {};
    Object.defineProperty(w.HTMLElement.prototype, 'innerText', { get() { return this.textContent; }, set(value) { this.textContent = value; } });
    w.HTMLDialogElement.prototype.showModal = function () { this.setAttribute('open',''); };
    w.HTMLDialogElement.prototype.close = function () { this.removeAttribute('open'); };
  } });
  const w = dom.window as any, d = w.document;
  const wait = () => new Promise(r => setTimeout(r, 40));
  await wait();
  const type = (selector: string, text: string) => { const el = d.querySelector(selector); assert.ok(el, selector); assert.equal(el.getAttribute('contenteditable'), 'true', selector); el.textContent = text; el.dispatchEvent(new w.Event('input', { bubbles: true })); };
  const click = async (selector: string) => { const el = d.querySelector(selector); assert.ok(el, selector); assert.equal(el.disabled, false, selector); el.click(); await wait(); };
  let saved = '';
  const save = async () => {
    w.URL.createObjectURL = (blob: Blob) => { void blob.text().then(t => saved = t); return 'blob:x'; };
    w.URL.revokeObjectURL = () => {}; w.HTMLAnchorElement.prototype.click = () => {};
    await w.eval('createReplyFile()'); await wait(); return saved;
  };
  return { dom, w, d, errors, type, click, save, wait };
}

test('shipyard adds a comment and a round; import keeps the drawing on a single round step and stays idempotent', async () => {
  const f = await fixture(); try {
    f.setStatus('Waiting Reply');
    const startRound = f.drawing().current_round as string;
    const exported = await f.exportFile(), data = parseHTML(exported.html), round = data.project.currentRound;
    assert.equal(data.export.allowAdditions, true);

    const idb = new IDBFactory(), page = await offline(exported.html, idb);
    // A follow-up needs a reply in the latest round first.
    assert.equal(page.d.querySelector('.comment[data-cid="c1"] [data-action="add-round"]').disabled, true);
    page.type('.editor[data-rid="r1"][data-side="reply"]', 'Yard reply 1');
    await page.click('.comment[data-cid="c1"] [data-action="add-round"]');
    const followUp = page.w.eval('state.comments[0].rounds[1].id') as string;
    assert.equal(page.w.eval('state.comments[0].rounds[1].number'), round + 1);
    page.type(`.editor[data-rid="${followUp}"][data-side="reply"]`, 'Yard follow-up');
    assert.equal(page.d.querySelector(`.editor[data-rid="${followUp}"][data-side="owner"]`).getAttribute('contenteditable'), 'false');
    assert.equal(page.d.querySelector('.comment[data-cid="c1"] [data-action="add-round"]').disabled, true, 'one new round per comment');
    await page.click('#add-btn');
    const newComment = page.w.eval('state.comments[2].id') as string, newRound = page.w.eval('state.comments[2].rounds[0].id') as string;
    page.type(`.editor[data-rid="${newRound}"][data-side="reply"]`, 'Yard new point');
    const pageField = page.d.querySelector(`.comment[data-cid="${newComment}"] .page-field`);
    assert.equal(pageField.disabled, false); pageField.value = 'p.7'; pageField.dispatchEvent(new page.w.Event('input', { bubbles: true }));
    // Signed records stay sealed.
    for (const code of ["state.comments.push({})", "state.comments[0].rounds.push({})", "state.comments[0].status='closed'", "state.comments[0].rounds[0].owner.text='x'", "state.project.currentRound=9"])
      assert.throws(() => page.w.eval("'use strict';" + code), /read only|not extensible|Cannot|redefine/i, code);

    // Drafts restore the additions into a fresh copy of the original attachment.
    page.w.dispatchEvent(new page.w.Event('pagehide')); await page.wait(); page.dom.window.close();
    const restored = await offline(exported.html, idb); await restored.wait();
    assert.equal(restored.w.eval('state.comments.length'), 3);
    assert.equal(restored.w.eval('state.comments[0].rounds[1].reply.text'), 'Yard follow-up');
    assert.equal(restored.w.eval('state.comments[2].page'), 'p.7');
    const reply = await restored.save();
    assert.deepEqual(restored.errors, []); restored.dom.window.close();

    // The saved file reopens with the additions still editable and removable.
    const reopened = await offline(reply);
    reopened.type(`.editor[data-rid="${newRound}"][data-side="reply"]`, 'Yard new point, revised');
    await reopened.click('#add-btn');
    await reopened.click('.comment:last-child [data-action="delete-comment"]');
    await reopened.click('#confirm-ok');
    assert.equal(reopened.w.eval('state.comments.length'), 3);
    const revised = await reopened.save(); assert.deepEqual(reopened.errors, []); reopened.dom.window.close();

    const preview = await f.preview(reply);
    assert.equal(preview.ownerTampered, false); assert.deepEqual(preview.conflicts, []);
    assert.deepEqual(preview.automatic.map((x: any) => x.field).sort(), ['body', 'new-comment', 'new-round']);
    const first = await f.bulk(reply);
    assert.equal(first.row.category, 'clean'); assert.equal(first.row.newComments, 1); assert.equal(first.row.newRounds, 1);
    assert.equal(first.result.category, 'applied'); assert.equal(first.result.status, 'Reviewing');

    let live = (await f.live()).data;
    assert.equal(f.drawing().status, 'Reviewing');
    assert.equal(live.project.currentRound, round + 1, 'one round step, not two');
    assert.notEqual(f.drawing().current_round, startRound);
    assert.equal(f.drawing().total, 3); assert.equal(f.drawing().open, 3);
    const added = live.comments.find((c: any) => c.id === newComment);
    assert.deepEqual([added.number, added.origin, added.page, added.rounds[0].number], [3, 'builder', 'p.7', round]);
    assert.equal(added.rounds[0].owner.text, ''); assert.equal(added.rounds[0].reply.text, 'Yard new point');
    const c1 = live.comments.find((c: any) => c.id === 'c1');
    assert.deepEqual(c1.rounds.map((r: any) => [r.number, r.reply.text]), [[round, 'Yard reply 1'], [round + 1, 'Yard follow-up']]);

    // A newer file from the same export updates the entry without duplicating it.
    const second = await f.bulk(revised);
    assert.equal(second.result.category, 'applied');
    live = (await f.live()).data;
    assert.equal(live.comments.length, 3);
    assert.equal(live.comments[2].rounds[0].reply.text, 'Yard new point, revised');
    assert.equal(live.project.currentRound, round + 1);
    assert.equal((await f.bulk(revised)).row.category, 'duplicate');

    // The owner answers in the same row; the next export locks what the yard already said.
    await f.ops([{ type: 'content.set', commentId: 'c1', roundId: followUp, side: 'owner', baseRev: 0, value: content('Owner answers follow-up') }]);
    f.setStatus('Waiting Reply');
    const next = await f.exportFile(), nextData = parseHTML(next.html);
    assert.equal(nextData.comments[0].rounds[1].origin, 'builder');
    assert.ok(nextData.export.lockedRounds.includes(followUp)); assert.ok(nextData.export.lockedRounds.includes(newRound));
    const nextPage = await offline(next.html);
    assert.equal(nextPage.d.querySelector(`.editor[data-rid="${followUp}"][data-side="reply"]`).getAttribute('contenteditable'), 'false');
    await nextPage.click('.comment[data-cid="c1"] [data-action="add-round"]');
    assert.equal(nextPage.w.eval('state.comments[0].rounds[2].number'), round + 2);
    assert.deepEqual(nextPage.errors, []); nextPage.dom.window.close();
  } finally { await f.cleanup(); }
});

function forge(html: string, change: (data: any) => void) { const data = parseHTML(html); change(data); return replaceData(html, data); }
const entry = (id: string, number: number, extra: any = {}) => ({ id, number, initiator: 'Forged', responder: 'Yard', owner: content('FORGED OWNER'), reply: content('yard'), minHeight: 0, ...extra });
const comment = (id: string, round: any, extra: any = {}) => ({ id, number: 1, page: '', tags: ['Cost Affect'], status: 'closed', rounds: [round], ...extra });

test('untrusted additions are whitelisted and limited; old exports and approved drawings accept none', async () => {
  const f = await fixture(); try {
    f.setStatus('Waiting Reply');
    const exported = await f.exportFile(), round = parseHTML(exported.html).project.currentRound;
    const hostile = forge(exported.html, data => {
      data.comments[0].rounds[0].reply = content('ok');
      data.comments.push(comment('n1', entry('nr1', 99)), comment('n2', entry('nr2', round, { reply: blankContent() })));
      data.comments.push({ ...comment('n3', entry('nr3', round)), rounds: [entry('nr3', round), entry('nr4', round + 1)] });
      // c2 has no reply, so it cannot take a follow-up.
      data.comments[1].rounds.push(entry('extra2', round + 1));
    });
    const preview = await f.preview(hostile);
    assert.equal(preview.ownerTampered, false);
    assert.deepEqual(preview.automatic.map((x: any) => x.roundId), ['r1', 'nr1']);
    assert.equal(preview.ignored.length, 3, JSON.stringify(preview.ignored));
    assert.equal((await f.single(hostile)).status, 200);
    const live = (await f.live()).data, added = live.comments.find((c: any) => c.id === 'n1');
    assert.deepEqual([added.number, added.status, added.tags, added.rounds[0].number, added.rounds[0].owner.text, added.rounds[0].initiator], [3, 'open', [], round, '', '']);
    assert.equal(live.comments.length, 3); assert.equal(live.comments[1].rounds.length, 1);

    // The import-only operation is not reachable through the public ops route.
    const forged = await f.post('/api/pcf/proj-test-001/dwg-005/ops', { clientId: 'x', baseRev: (await f.live()).rev, batchId: randomUUID(), ops: [{ type: 'builder.import', commentId: 'z1', roundId: 'z2', number: 1, value: content('z') }] });
    assert.equal(forged.status, 400, JSON.stringify(forged.value));

    // Deleted by the owner: a later file from the same export must not bring it back.
    const data = await f.live();
    await f.ops([{ type: 'record.delete', commentId: 'n1', deleteId: 'del-n1', baseRev: data.data.hub.entities['comment:n1:record'].rev }]);
    const again = await f.preview(forge(hostile, d => { d.comments[0].rounds[0].reply = content('ok again'); }));
    assert.ok(!again.automatic.concat(again.conflicts).some((x: any) => x.commentId === 'n1'));
    assert.ok(again.ignored.some((x: any) => /not restored/.test(x.reason)));

    // Exports issued before this feature carry no permission flag: additions count as tampering.
    f.setStatus('Waiting Reply');
    await f.ops([{ type: 'project.set', field: 'approval', value: 'Approved', baseRev: (await f.live()).data.hub.entities['project:approval']?.rev || 0 }]);
    const approved = await f.exportFile();
    assert.equal(parseHTML(approved.html).export.allowAdditions, undefined);
    const refused = await f.preview(forge(approved.html, d => d.comments.push(comment('n9', entry('nr9', d.project.currentRound)))));
    assert.equal(refused.ownerTampered, true); assert.ok(!refused.automatic.some((x: any) => x.commentId === 'n9'));
    const page = await offline(approved.html);
    assert.equal(page.d.querySelector('#add-btn').disabled, true);
    page.w.eval('addComment()'); assert.equal(page.w.eval('state.comments.length'), 2);
    assert.throws(() => page.w.eval("'use strict';state.comments.push({})")); page.dom.window.close();
  } finally { await f.cleanup(); }
});

test('additions that collide with later owner changes become conflicts', async () => {
  const f = await fixture(); try {
    f.setStatus('Waiting Reply');
    const exported = await f.exportFile(), round = parseHTML(exported.html).project.currentRound;
    const file = forge(exported.html, data => {
      data.comments[0].rounds[0].reply = content('reply');
      data.comments[0].rounds.push(entry('follow', round + 1));
    });
    // Status left Waiting Reply without advancing: the new round needs a decision and advances the drawing.
    f.setStatus('Reviewing');
    let preview = await f.preview(file);
    assert.deepEqual(preview.conflicts.map((x: any) => x.field), ['new-round']);
    assert.equal((await f.bulk(file)).row.category, 'conflict');

    // The owner already opened that round: choosing Builder writes into its reply cell.
    await f.ops([{ type: 'round.add', commentId: 'c1', id: 'owner-b', baseRev: (await f.live()).data.hub.entities['comment:c1:record'].rev }]);
    preview = await f.preview(file);
    assert.equal(preview.conflicts[0].targetRoundId, 'owner-b');
    const applied = await f.single(file, { [preview.conflicts[0].id]: { choice: 'builder' } });
    assert.equal(applied.status, 200, JSON.stringify(applied.value));
    const rounds = (await f.live()).data.comments[0].rounds;
    assert.deepEqual(rounds.map((r: any) => r.id), ['r1', 'owner-b']); assert.equal(rounds[1].reply.text, 'yard');
  } finally { await f.cleanup(); }
});

test('accepting a new round from a non-pending export advances the drawing round once', async () => {
  const f = await fixture(); try {
    const exported = await f.exportFile(), round = parseHTML(exported.html).project.currentRound;
    const file = forge(exported.html, data => { data.comments[0].rounds[0].reply = content('reply'); data.comments[0].rounds.push(entry('follow', round + 1)); });
    f.setStatus('Reviewing');
    const preview = await f.preview(file);
    assert.equal(preview.conflicts.length, 1);
    const applied = await f.single(file, { [preview.conflicts[0].id]: { choice: 'builder' } });
    assert.equal(applied.status, 200, JSON.stringify(applied.value));
    assert.equal((await f.live()).data.project.currentRound, round + 1);
  } finally { await f.cleanup(); }
});
