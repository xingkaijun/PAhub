import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { JSDOM, VirtualConsole } from 'jsdom';
import { ROOT_DIR } from '../src/config.ts';
import { parseHTML, replaceData } from '../src/pcf-html.ts';

const template = readFileSync(path.join(ROOT_DIR, 'pcf/template/PG-PCF-hub.html'), 'utf8');
function browser(context?: any) {
  const errors: string[] = [], console = new VirtualConsole(); console.on('jsdomError', e => errors.push(e.message));
  const value = parseHTML(template); value.hub = { rev: 1, entities: {} };
  const dom = new JSDOM(replaceData(template, value), { url: 'http://pahub.test/pcf/p/d', runScripts: 'dangerously', pretendToBeVisual: true, virtualConsole: console, beforeParse(w) {
    (w as any).structuredClone = structuredClone; Object.defineProperty(w.crypto, 'randomUUID', { value: randomUUID });
    (w as any).ResizeObserver = class { observe() {} disconnect() {} }; w.HTMLElement.prototype.scrollIntoView = () => {};
    Object.defineProperty(w.HTMLElement.prototype, 'innerText', { get() { return this.textContent; }, set(v) { this.textContent = v; } });
    w.HTMLDialogElement.prototype.showModal = function () { this.setAttribute('open', ''); };
    w.HTMLDialogElement.prototype.close = function () { this.removeAttribute('open'); };
    if (context) (w as any).PAHUB = context;
    (w as any).fetch = async () => ({ ok: true, json: async () => ({ online: [] }) });
  } });
  return { dom, w: dom.window, errors };
}
const plain = (value: unknown) => JSON.parse(JSON.stringify(value));
const hosted = { projectId: 'p', drawingId: 'd', rev: 1, apiBase: '/api' };
const settle = () => new Promise(resolve => setTimeout(resolve, 0));
const confirmDialog = (w: any) => w.document.querySelector('#confirm-dialog') as HTMLDialogElement;
const answer = (w: any, action: 'confirm-ok' | 'confirm-cancel') => w.document.querySelector(`#confirm-dialog [data-action=${action}]`).click();

test('person filter lists owners and builders; Close shown closes only the open comments in view', async () => {
  const b = browser(hosted);
  try {
    b.w.eval(`addComment();addComment();addComment();addComment();
      state.comments[0].rounds[0].initiator='Alice';
      state.comments[1].rounds[0].initiator='Bob';
      state.comments[2].rounds[0].initiator='Alice';state.comments[2].rounds[0].responder='Carol';
      state.comments[3].rounds[0].initiator='Alice';setCommentStatus(state.comments[3],'closed');render()`);
    const select = b.w.document.querySelector<HTMLSelectElement>('#person-filter')!;
    assert.deepEqual([...select.options].map(o => o.textContent), ['All people', 'Alice', 'Bob', 'Carol']);
    assert.equal(b.w.eval('matched().length'), 4);

    select.value = 'Alice'; select.dispatchEvent(new b.w.Event('change'));
    assert.equal(b.w.eval('matched().length'), 3);
    select.value = 'Carol'; select.dispatchEvent(new b.w.Event('change'));
    assert.equal(b.w.eval('matched().length'), 1, 'the Builder name matches too');

    select.value = 'Alice'; select.dispatchEvent(new b.w.Event('change'));
    b.w.document.querySelector<HTMLButtonElement>('#bulk-close-btn')!.click();
    assert.ok(confirmDialog(b.w).hasAttribute('open'), 'the in-page confirm dialog opens');
    assert.match(String(b.w.document.querySelector('#confirm-message')!.textContent), /Close 2 open comment/);
    assert.deepEqual(plain(b.w.eval('state.comments.map(c=>c.status)')), ['open', 'open', 'open', 'closed'], 'nothing closes before the answer');
    answer(b.w, 'confirm-ok'); await settle();
    assert.equal(confirmDialog(b.w).hasAttribute('open'), false);
    assert.deepEqual(plain(b.w.eval('state.comments.map(c=>c.status)')), ['closed', 'open', 'closed', 'closed']);
    assert.ok(b.w.eval('state.comments[0].closedBy !== undefined || !window.PAHUB.user'), 'closing keeps the usual attribution');

    b.w.document.querySelector<HTMLButtonElement>('#bulk-close-btn')!.click(); await settle();
    assert.equal(confirmDialog(b.w).hasAttribute('open'), false, 'nothing left to confirm');
    assert.deepEqual(plain(b.w.eval('state.comments.map(c=>c.status)')), ['closed', 'open', 'closed', 'closed']);

    b.w.eval('resetFilters();render()');
    assert.equal(select.value, 'all'); assert.equal(b.w.eval('matched().length'), 4);
    assert.deepEqual(b.errors, []);
  } finally { b.w.close(); }
});

test('person filter falls back to everyone when the chosen name no longer exists; declining keeps comments open', async () => {
  const b = browser(hosted);
  try {
    b.w.eval(`addComment();state.comments[0].rounds[0].initiator='Alice';render();personFilter='Alice';render()`);
    assert.equal(b.w.eval('matched().length'), 1);
    b.w.document.querySelector<HTMLButtonElement>('#bulk-close-btn')!.click();
    answer(b.w, 'confirm-cancel'); await settle();
    assert.equal(b.w.eval('state.comments[0].status'), 'open');
    b.w.eval(`state.comments[0].rounds[0].initiator='';render()`);
    assert.equal(b.w.eval('personFilter'), 'all');
    assert.deepEqual(b.errors, []);
  } finally { b.w.close(); }
});

test('Export and set Waiting Reply asks first, then sends markWaitingReply; plain Export never does', async () => {
  const b = browser(hosted);
  try {
    b.w.eval(`window.calls=[];hubExchangeRequest=async(tail,body)=>{window.calls.push({tail,body});return {exportId:'x',filename:'f.html',drawingStatus:body&&body.markWaitingReply?'Waiting Reply':undefined};};hubExportDownload=async()=>{};`);
    let pending = b.w.eval('hubExportMark()');
    assert.ok(confirmDialog(b.w).hasAttribute('open'));
    answer(b.w, 'confirm-cancel'); await pending;
    assert.equal(b.w.eval('calls.length'), 0, 'declined: nothing is exported');
    pending = b.w.eval('hubExportMark()');
    answer(b.w, 'confirm-ok'); await pending;
    assert.deepEqual(JSON.parse(String(b.w.eval('JSON.stringify(calls)'))), [{ tail: 'exports', body: { markWaitingReply: true } }]);
    assert.match(String(b.w.eval('document.querySelector("#toast").textContent')), /Waiting Reply/);
    // The click handler receives the MouseEvent as its first argument; that must not count as opting in.
    await b.w.eval('hubExport({type:"click"})');
    assert.deepEqual(JSON.parse(String(b.w.eval('JSON.stringify(calls[1])'))), { tail: 'exports', body: {} });
    assert.deepEqual(b.errors, []);
  } finally { b.w.close(); }
});

test('import preview names the open comments that still have no reply', () => {
  const b = browser(hosted);
  try {
    const html = String(b.w.eval('hubUnansweredHTML({unanswered:[{commentNumber:3,round:1},{commentNumber:12,round:1}]})'));
    assert.match(html, /No reply yet \(2\)/); assert.match(html, /C-0003/); assert.match(html, /C-0012/);
    assert.match(String(b.w.eval('hubUnansweredHTML({unanswered:[]})')), /Every open comment/);
    assert.match(String(b.w.eval('hubUnansweredHTML({})')), /No reply yet \(0\)/);
  } finally { b.w.close(); }
});
