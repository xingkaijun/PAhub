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
  const bulk = async (html: string, beforeApply?: () => void) => {
    const form = new FormData(); form.append('files', new Blob([html]), 'reply.html');
    const set = await (await fetch(origin + '/api/projects/proj-test-001/builder-replies/preview', { method: 'POST', headers: admin, body: form })).json() as any;
    const row = set.files[0];
    beforeApply?.();
    const results = ['clean','owner-tampered'].includes(row.category) ? (await post(`/api/projects/proj-test-001/builder-replies/${set.importSetId}/apply`, { fileIds: [row.id], batchId: randomUUID() })).value.results : [];
    return { row, result: results[0], setId: set.importSetId };
  };
  const single = async (html: string, choices: Record<string, any> = {}, confirmReopen = false) => {
    const preview = (await post(base + 'imports', { step: 'preview', html })).value;
    return post(base + 'imports', { step: 'apply', clientId: 'importer', html, previewToken: preview.previewToken, batchId: randomUUID(), choices, confirmReopen });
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

test('untrusted additions are whitelisted and deleted entries stay deleted', async () => {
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

    // Changing the permission flag on the returned file invalidates the read-only signature.
    assert.equal((await f.preview(forge(exported.html, d => { delete d.export.allowAdditions; }))).ownerTampered, true);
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

function addedFile(html: string, text = 'Yard question', page = 'p1') {
  return forge(html, d => d.comments.push(comment('new1', entry('b1', d.project.currentRound, { reply: content(text) }), { page })));
}

test('approved exports accept new open items only after explicit review, preserving closures and clearing sign-offs once', async () => {
  const f = await fixture(); try {
    await f.ops(['c1','c2'].map(commentId => ({ type: 'comment.status', commentId, value: 'closed', baseRev: 0 })));
    f.setStatus('Approved');
    const initial = await f.live(), before = f.drawing();
    assert.equal(initial.data.project.approval, 'Approved');
    const db = f.hub.db;
    for (const who of ['engineer_a', '__approved__']) db.prepare("INSERT OR REPLACE INTO review_tracker(project_id,drawing_id,raw_drawing_ref,reviewer_id,done,done_at) VALUES('proj-test-001','dwg-005','dwg-005',?,1,datetime('now'))").run(who);
    const signoffs = () => db.prepare("SELECT COUNT(*) AS n FROM review_tracker WHERE drawing_id='dwg-005' AND (done=1 OR done_at IS NOT NULL)").get()?.n;
    const signedBefore = signoffs(); assert.ok(Number(signedBefore) >= 2);
    const exp = await f.exportFile();
    const offlinePage = await offline(exp.html);
    await offlinePage.click('#add-btn');
    offlinePage.type('.comment:last-child .editor[data-side="reply"]', 'Clarify the joint');
    const html = await offlinePage.save(); offlinePage.dom.window.close();
    const p = await f.preview(html);
    assert.deepEqual(p.reopen, { comments: 1, rounds: 0 });
    const {row, setId} = await f.bulk(html);
    assert.equal(row.category, 'reopen');
    const bulk = await f.post('/api/projects/proj-test-001/builder-replies/' + setId + '/apply', { fileIds:[row.id], batchId:randomUUID(), confirmReopen:true });
    assert.equal(bulk.value.results[0].category, 'reopen');
    assert.equal((await f.single(html)).status, 409);
    assert.deepEqual(f.drawing(), before); assert.equal(signoffs(), signedBefore);
    assert.equal((await f.live()).rev, initial.rev);
    const reply = await f.single(html, {}, true);
    assert.equal(reply.status, 200, JSON.stringify(reply.value.error));
    const data = (await f.live()).data;
    assert.equal(data.project.approval, 'Under review'); assert.equal(f.drawing().status, 'Reviewing');
    assert.equal(f.drawing().current_round, before.current_round); assert.equal(signoffs(), 0);
    assert.deepEqual(data.comments.map((c:any) => c.status), ['closed','closed','open']);
    assert.equal(data.approvalHistory.at(-1).from, 'Approved');
    assert.match(data.approvalHistory.at(-1).reason, /Builder/);
    const audit = db.prepare("SELECT detail FROM audit_log WHERE action='BUILDER_REPLY' AND row_id='dwg-005'").all();
    assert.equal(audit.length, 1);
    const detail = JSON.parse(String(audit[0].detail));
    assert.equal(detail.reopened.clientId, 'importer'); assert.equal(detail.reopened.comments, 1);
    assert.equal(detail.clearedSignoffs.__approved__.done, true);
    f.setStatus('Approved');
    assert.equal((await f.bulk(html)).row.category, 'duplicate');
    assert.equal((await f.single(html, {}, true)).status, 409);
    assert.equal(f.drawing().status, 'Approved');
  } finally { await f.cleanup(); }
});

test('status-only approval after preview blocks stale single and bulk applies, including later revisions of an imported export', async () => {
  const f = await fixture(); try {
    const exp = await f.exportFile();
    const first = forge(exp.html, d => { d.comments[0].rounds[0].reply = content('first'); });
    assert.equal((await f.single(first)).status, 200);
    const html = addedFile(first), p = await f.preview(html);
    const upload = await f.bulk(html, () => { f.setStatus('Approved'); });
    assert.equal(upload.row.category, 'clean'); assert.equal(upload.result.category, 'reopen');
    const stale = await f.post('/api/pcf/proj-test-001/dwg-005/imports', {step:'apply',html,clientId:'owner',previewToken:p.previewToken,batchId:randomUUID(),confirmReopen:true});
    assert.equal(stale.status,409);
    assert.equal((await f.single(html)).status,409); assert.equal(f.drawing().total,2);
    assert.equal((await f.single(html, {}, true)).status,200);
    assert.equal(f.drawing().status,'Reviewing'); assert.equal(f.drawing().total,3);
  } finally { await f.cleanup(); }
});

test('approved follow-up advances once; plain replies and Approved with comments do not reopen', async () => {
  const f = await fixture(); try {
    f.setStatus('Approved');
    const exp = await f.exportFile(), round = parseHTML(exp.html).project.currentRound;
    const first = forge(exp.html, d => { d.comments[0].rounds[0].reply = content('answer'); });
    assert.equal((await f.preview(first)).reopen, undefined);
    assert.equal((await f.single(first)).status, 200); assert.equal(f.drawing().status, 'Approved');
    const html = forge(first, d => d.comments[0].rounds.push(entry('follow', round + 1)));
    assert.deepEqual((await f.preview(html)).reopen, { comments: 0, rounds: 1 });
    assert.equal((await f.single(html, {}, true)).status,200);
    assert.equal((await f.live()).data.project.currentRound, round + 1);
    assert.equal(f.drawing().status,'Reviewing');
    await f.ops([{type:'project.set',field:'approval',value:'Approved with comments',baseRev:0}]);
    f.setStatus('Approved');
    const next = addedFile((await f.exportFile()).html);
    assert.equal((await f.bulk(next)).result.category, 'applied');
    assert.equal(f.drawing().status,'Approved');
    assert.equal((await f.live()).data.project.approval,'Approved with comments');
  } finally { await f.cleanup(); }
});

test('Builder records are scoped to their export and protect manual reply and page decisions', async () => {
  const f = await fixture(); try {
    const x = await f.exportFile(), y = await f.exportFile();
    assert.equal((await f.single(addedFile(x.html))).status, 200);
    const other = await f.preview(addedFile(y.html,'different export'));
    assert.equal(other.automatic.length,0); assert.equal(other.ignored.length,1);
    assert.match(other.ignored[0].reason,/another export/);
    const page = await f.bulk(addedFile(x.html, 'Yard question','p2'));
    assert.equal(page.result.category,'applied');
    let data = (await f.live()).data;
    assert.equal(data.comments[2].page,'p2');
    await f.ops([
      {type:'content.set',commentId:'new1',roundId:'b1',side:'reply',value:content('owner fix'),baseRev:data.hub.entities['round:b1:reply'].rev},
      {type:'comment.meta',commentId:'new1',value:{page:'owner page'},baseRev:data.hub.entities['comment:new1:meta'].rev}
    ]);
    const second = addedFile(x.html,'second','p3'), preview = await f.preview(second);
    assert.deepEqual(preview.conflicts.map((x:any)=>x.field).sort(),['addition','page']);
    assert.equal((await f.single(second,{'b1:add':{choice:'merge',value:content('manual merge')},'b1:page':{choice:'server'}})).status,200);
    const third = await f.bulk(addedFile(x.html,'third','p4'));
    assert.equal(third.row.category,'conflict'); assert.equal(third.row.conflicts,2);
    data = (await f.live()).data;
    assert.equal(data.comments[2].rounds[0].reply.text,'manual merge');
    assert.equal(data.comments[2].page,'owner page');
  } finally { await f.cleanup(); }
});

test('discarding an offline draft restores saved Builder records and page references', async () => {
  const f=await fixture(); try {
    const original=await offline((await f.exportFile()).html);
    await original.click('#add-btn'); original.type('.comment:last-child .editor[data-side="reply"]','saved question');
    const saved=await original.save(); original.dom.window.close();
    const idb=new IDBFactory(), editor=await offline(saved,idb);
    const field=editor.d.querySelector('.comment:last-child .page-field');
    field.value='p2'; field.dispatchEvent(new editor.w.Event('input',{bubbles:true}));
    editor.w.dispatchEvent(new editor.w.Event('pagehide')); await editor.wait(); editor.dom.window.close();
    const reopened=await offline(saved,idb); await reopened.wait();
    assert.equal(reopened.d.querySelector('.comment:last-child .page-field').value,'p2');
    await reopened.click('.comment:last-child [data-action="delete-comment"]'); await reopened.click('#confirm-ok');
    reopened.w.dispatchEvent(new reopened.w.Event('pagehide')); await reopened.wait(); reopened.dom.window.close();
    const restored=await offline(saved,idb); await restored.wait();
    assert.equal(restored.w.eval('state.comments.length'),2);
    await restored.click('#builder-discard'); await restored.click('#confirm-ok');
    assert.equal(restored.w.eval('state.comments.length'),3); assert.equal(restored.w.eval('dirty()'),false);
    assert.equal(restored.w.eval('state.comments[2].page'),'');
    assert.equal(restored.w.eval('state.comments[2].rounds[0].reply.text'),'saved question');
    assert.deepEqual(restored.errors,[]); restored.dom.window.close();
  } finally { await f.cleanup(); }
});

test('keeping the server round declines the only Builder addition without reopening the drawing', async () => {
  const f = await fixture(); try {
    const exp = await f.exportFile();
    const html = forge(exp.html, d => {
      d.comments[0].rounds[0].reply = content('answer');
      d.comments[0].rounds.push(entry('follow', d.project.currentRound + 1));
    });
    await f.ops([{ type: 'round.add', commentId: 'c1', id: 'owner-next', baseRev: (await f.live()).data.hub.entities['comment:c1:record'].rev }]);
    f.setStatus('Approved');
    const p = await f.preview(html);
    assert.equal(p.reopen.rounds, 1);
    assert.equal(p.conflicts[0].targetRoundId, 'owner-next');
    const result = await f.single(html, { [p.conflicts[0].id]: { choice: 'server' } });
    assert.equal(result.status, 200);
    assert.equal(f.drawing().status, 'Approved');
    assert.equal((await f.live()).data.comments[0].rounds[1].reply.text, '');
  } finally { await f.cleanup(); }
});

test('failed reopen rolls back the PCF, approval, sign-offs and audit before retry', async () => {
  const f = await fixture(); try {
    f.setStatus('Approved');
    const db = f.hub.db, html = addedFile((await f.exportFile()).html);
    const before = await f.live(), drawing = f.drawing();
    db.exec("UPDATE review_tracker SET done=1 WHERE drawing_id='dwg-005'; CREATE TRIGGER fail_reopen BEFORE INSERT ON pcf_builder_reply_versions BEGIN SELECT RAISE(ABORT,'test reopen rollback'); END");
    const signed = () => db.prepare("SELECT COUNT(*) AS n FROM review_tracker WHERE drawing_id='dwg-005' AND done=1").get()?.n;
    const count = signed(); assert.ok(Number(count) > 0);
    const preview = await f.preview(html);
    const req = { step:'apply', html, clientId:'owner', previewToken:preview.previewToken, batchId:randomUUID(), confirmReopen:true };
    const url = '/api/pcf/proj-test-001/dwg-005/imports';
    assert.equal((await f.post(url, req)).status, 500);
    assert.deepEqual(await f.live(), before); assert.deepEqual(f.drawing(), drawing); assert.equal(signed(), count);
    assert.equal(db.prepare("SELECT COUNT(*) AS n FROM audit_log WHERE action='BUILDER_REPLY'").get()?.n, 0);
    db.exec('DROP TRIGGER fail_reopen');
    assert.equal((await f.post(url, req)).status, 200);
    assert.equal((await f.post(url, req)).status, 200);
    assert.equal(f.drawing().status, 'Reviewing'); assert.equal(f.drawing().total, 3); assert.equal(signed(),0);
    assert.equal(db.prepare("SELECT COUNT(*) AS n FROM audit_log WHERE action='BUILDER_REPLY'").get()?.n, 1);
  } finally { await f.cleanup(); }
});
