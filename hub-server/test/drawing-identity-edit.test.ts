import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { MessageChannel } from 'node:worker_threads';
import { build } from 'esbuild';
import { JSDOM } from 'jsdom';
import { createHub } from '../src/app.ts';
import { ROOT_DIR } from '../src/config.ts';

const schedulerChannels: MessageChannel[] = [];
const NativeMessageChannel = globalThis.MessageChannel;
(globalThis as any).IS_REACT_ACT_ENVIRONMENT = true;
(globalThis as any).MessageChannel = class extends MessageChannel {
  constructor() {
    super();
    schedulerChannels.push(this);
  }
};

after(() => {
  for (const channel of schedulerChannels) {
    channel.port1.close();
    channel.port2.close();
  }
  (globalThis as any).MessageChannel = NativeMessageChannel;
  (globalThis as any).IS_REACT_ACT_ENVIRONMENT = true;
});

let uiPromise: Promise<any> | undefined;
let uiDom: JSDOM | undefined;
let uiDescriptors: Record<string, PropertyDescriptor | undefined> = {};

function installUiGlobals() {
  if (uiDom) return uiDom;
  const dom = new JSDOM('<div id="root"></div>', { url: 'http://localhost' });
  const globals = ['window', 'document', 'navigator', 'HTMLInputElement', 'HTMLElement', 'Node', 'Event'] as const;
  uiDescriptors = Object.fromEntries(globals.map(key => [key, Object.getOwnPropertyDescriptor(globalThis, key)]));
  for (const key of globals) {
    const value = key === 'window' ? dom.window
      : key === 'document' ? dom.window.document
        : key === 'navigator' ? dom.window.navigator
          : key === 'HTMLInputElement' ? dom.window.HTMLInputElement
            : key === 'HTMLElement' ? dom.window.HTMLElement
              : key === 'Node' ? dom.window.Node
                : dom.window.Event;
    Object.defineProperty(globalThis, key, { value, configurable: true, writable: true });
  }
  uiDom = dom;
  return dom;
}

function drawing(hasPcf: boolean) {
  return {
    id: 'dwg-1',
    customId: '001',
    drawingNo: 'D-001',
    title: 'Test drawing',
    discipline: 'Hull',
    assignees: [],
    status: 'Reviewing',
    currentRound: 'B',
    version: '3',
    manualCommentsCount: 12,
    manualOpenCommentsCount: 4,
    logs: [],
    remarks: [],
    statusHistory: [],
    hasPcf,
  };
}

function drawerProps(
  state: any,
  hasPcf: boolean,
  updates: Array<{ id: string; patch: any }>,
  overrides: { drawing?: any; drawings?: any[] } = {},
) {
  const current = overrides.drawing ?? drawing(hasPcf);
  return {
    drawing: current,
    drawings: overrides.drawings ?? [current],
    activeProjectId: 'proj-1',
    reviewers: ['Reviewer A'],
    disciplines: ['Hull', 'Piping'],
    trackerEntry: {},
    pcfOnline: 0,
    isEditMode: state.isEditMode,
    canWrite: state.canWrite,
    canGoPrev: false,
    canGoNext: false,
    onPrev() {},
    onNext() {},
    onClose() {},
    onUpdate(id: string, patch: any) {
      updates.push({ id, patch });
    },
    onAddRemark() {},
    onToggleRemark() {},
    onToggleTrackerDone() {},
  };
}

function loadUi() {
  if (!uiPromise) {
    installUiGlobals();
    uiPromise = (async () => {
      const result = await build({
        stdin: {
          contents: [
            "export { DrawingDetailDrawer } from './components/DrawingDetailDrawer';",
            "export { UnsavedChangesIndicator } from './components/UnsavedChangesIndicator';",
            "export { findDuplicateCustomId, findBulkDuplicateCustomIds } from './lib/drawing-id';",
            "export { useStore } from './store';",
            "export { act, createElement } from 'react';",
            "export { createRoot } from 'react-dom/client';",
          ].join('\n'),
          resolveDir: ROOT_DIR,
          loader: 'tsx',
        },
        bundle: true,
        write: false,
        format: 'esm',
        platform: 'browser',
        logLevel: 'silent',
        define: {
          'import.meta.env': JSON.stringify({ MODE: 'hub', VITE_DATA_API_TOKEN: '' }),
        },
      });
      const code = Buffer.from(result.outputFiles[0].contents).toString('base64');
      return import('data:text/javascript;base64,' + code);
    })();
  }
  return uiPromise;
}

async function mountDrawer(
  ui: any,
  state: { isEditMode: boolean; canWrite: boolean },
  hasPcf: boolean,
  overrides: { drawing?: any; drawings?: any[] } = {},
) {
  const dom = installUiGlobals();
  const updates: Array<{ id: string; patch: any }> = [];
  const originalState = { isEditMode: ui.useStore.getState().isEditMode };
  ui.useStore.setState({ isEditMode: state.isEditMode });
  const mount = dom.window.document.getElementById('root') || dom.window.document.body.appendChild(dom.window.document.createElement('div'));
  const root = ui.createRoot(mount);
  let mounted = true;
  try {
    await ui.act(async () => root.render(ui.createElement(ui.DrawingDetailDrawer, drawerProps(state, hasPcf, updates, overrides))));
  } catch (error) {
    mounted = false;
    root.unmount();
    ui.useStore.setState(originalState);
    throw error;
  }
  return {
    dom,
    root,
    updates,
    async cleanup() {
      try {
        if (mounted) await ui.act(async () => root.unmount());
      } finally {
        ui.useStore.setState(originalState);
        for (const [key, descriptor] of Object.entries(uiDescriptors)) descriptor ? Object.defineProperty(globalThis, key, descriptor) : Reflect.deleteProperty(globalThis, key);
        uiDom?.window.close();
        uiDom = undefined;
        uiDescriptors = {};
      }
    },
  };
}

function changeValue(dom: JSDOM, element: HTMLInputElement, value: string) {
  const setter = Object.getOwnPropertyDescriptor(dom.window.HTMLInputElement.prototype, 'value')!.set!;
  setter.call(element, value);
  element.dispatchEvent(new dom.window.Event('input', { bubbles: true }));
}

function blurInput(dom: JSDOM, element: HTMLInputElement) {
  element.dispatchEvent(new dom.window.FocusEvent('focusout', { bubbles: true }));
}

async function uiFixture(
  state: { isEditMode: boolean; canWrite: boolean },
  hasPcf: boolean,
  overrides: { drawing?: any; drawings?: any[] } = {},
) {
  const ui = await loadUi();
  const mounted = await mountDrawer(ui, state, hasPcf, overrides);
  return { ui, ...mounted };
}

test('DrawingDetailDrawer locks basic info by default, hides Checked status, and edits after unlock', async () => {
  const f = await uiFixture({ isEditMode: true, canWrite: true }, false);
  try {
    const basicIds = ['drawer-custom-id', 'drawer-drawing-no', 'drawer-title', 'drawer-discipline', 'drawer-ver'];
    for (const id of basicIds) {
      const el = f.dom.window.document.getElementById(id) as HTMLInputElement | HTMLSelectElement;
      assert.equal(el.disabled, true, `${id} should be locked by default`);
    }
    assert.equal(f.dom.window.document.body.textContent?.includes('Checked'), false);

    const lockBtn = f.dom.window.document.querySelector('[data-testid="drawer-basic-info-lock"]') as HTMLButtonElement;
    assert.ok(lockBtn);
    assert.equal(lockBtn.getAttribute('aria-pressed'), 'false');
    await f.ui.act(async () => lockBtn.click());
    assert.equal(lockBtn.getAttribute('aria-pressed'), 'true');

    const fields = ['drawer-custom-id', 'drawer-drawing-no', 'drawer-title'].map(id => f.dom.window.document.getElementById(id) as HTMLInputElement);
    assert.deepEqual(fields.map(input => input.value), ['001', 'D-001', 'Test drawing']);
    for (const input of fields) {
      assert.equal(input.disabled, false);
      assert.equal(input.readOnly, false);
    }
    await f.ui.act(async () => changeValue(f.dom, fields[0], '002'));
    assert.deepEqual(f.updates, [], 'ID keystrokes stay in the draft until editing ends');
    await f.ui.act(async () => blurInput(f.dom, fields[0]));
    await f.ui.act(async () => changeValue(f.dom, fields[1], 'D-002'));
    await f.ui.act(async () => changeValue(f.dom, fields[2], 'Revised title'));
    assert.deepEqual(f.updates, [
      { id: 'dwg-1', patch: { customId: '002' } },
      { id: 'dwg-1', patch: { drawingNo: 'D-002' } },
      { id: 'dwg-1', patch: { title: 'Revised title' } },
    ]);

    // Switching to another drawing re-locks basic info.
    const second = { ...drawing(false), id: 'dwg-2', customId: '002' };
    await f.ui.act(async () => f.root.render(f.ui.createElement(f.ui.DrawingDetailDrawer, drawerProps({ isEditMode: true, canWrite: true }, false, f.updates, { drawing: second }))));
    for (const id of basicIds) {
      const el = f.dom.window.document.getElementById(id) as HTMLInputElement | HTMLSelectElement;
      assert.equal(el.disabled, true, `${id} should re-lock on drawing change`);
    }
  } finally {
    await f.cleanup();
  }
});

test('DrawingDetailDrawer keeps identity fields editable after unlock for PCF drawings and protects PCF-owned fields', async () => {
  const f = await uiFixture({ isEditMode: true, canWrite: true }, true);
  try {
    const lockBtn = f.dom.window.document.querySelector('[data-testid="drawer-basic-info-lock"]') as HTMLButtonElement;
    await f.ui.act(async () => lockBtn.click());
    for (const id of ['drawer-custom-id', 'drawer-drawing-no', 'drawer-title']) {
      const input = f.dom.window.document.getElementById(id) as HTMLInputElement;
      assert.equal(input.disabled, false);
      assert.equal(input.readOnly, false);
    }
    for (const id of ['drawer-ver', 'drawer-total-cmt', 'drawer-open-cmt']) {
      const input = f.dom.window.document.getElementById(id) as HTMLInputElement;
      assert.equal(input.readOnly, true);
    }
    assert.equal(f.dom.window.document.getElementById('drawer-drawing-no')!.getAttribute('title'), 'Changes also sync to the linked PCF');
    assert.equal(f.dom.window.document.getElementById('drawer-title')!.getAttribute('title'), 'Changes also sync to the linked PCF');
  } finally {
    await f.cleanup();
  }
});

test('DrawingDetailDrawer detects duplicate customId and blocks onUpdate', async () => {
  const first = drawing(false);
  const second = { ...drawing(false), id: 'dwg-2', customId: '002', drawingNo: 'D-002' };
  const f = await uiFixture({ isEditMode: true, canWrite: true }, false, { drawing: first, drawings: [first, second] });
  try {
    const lockBtn = f.dom.window.document.querySelector('[data-testid="drawer-basic-info-lock"]') as HTMLButtonElement;
    await f.ui.act(async () => lockBtn.click());
    const idInput = f.dom.window.document.getElementById('drawer-custom-id') as HTMLInputElement;
    await f.ui.act(async () => changeValue(f.dom, idInput, ' 002 '));
    assert.equal(f.updates.length, 0);
    assert.equal(idInput.getAttribute('aria-invalid'), 'true');
    const errEl = f.dom.window.document.querySelector('[data-testid="drawer-custom-id-error"]');
    assert.ok(errEl);
    assert.ok(errEl.textContent?.includes('002'));
    await f.ui.act(async () => blurInput(f.dom, idInput));
    assert.equal(f.updates.length, 0);
    assert.equal(idInput.value, '001', 'a conflicting ID falls back to the stored one');
    assert.equal(f.dom.window.document.querySelector('[data-testid="drawer-custom-id-error"]'), null);
  } finally {
    await f.cleanup();
  }
});

test('DrawingDetailDrawer never saves a half-typed ID on the way to a duplicate', async () => {
  const first = drawing(false);
  const second = { ...drawing(false), id: 'dwg-2', customId: '002', drawingNo: 'D-002' };
  const f = await uiFixture({ isEditMode: true, canWrite: true }, false, { drawing: first, drawings: [first, second] });
  try {
    const lockBtn = f.dom.window.document.querySelector('[data-testid="drawer-basic-info-lock"]') as HTMLButtonElement;
    await f.ui.act(async () => lockBtn.click());
    const idInput = f.dom.window.document.getElementById('drawer-custom-id') as HTMLInputElement;
    for (const value of ['', '0', '00', '002']) await f.ui.act(async () => changeValue(f.dom, idInput, value));
    await f.ui.act(async () => blurInput(f.dom, idInput));
    assert.deepEqual(f.updates, []);
    assert.equal(idInput.value, '001');
    for (const value of ['00', '003']) await f.ui.act(async () => changeValue(f.dom, idInput, value));
    await f.ui.act(async () => blurInput(f.dom, idInput));
    assert.deepEqual(f.updates, [{ id: 'dwg-1', patch: { customId: '003' } }]);
  } finally {
    await f.cleanup();
  }
});

test('UnsavedChangesIndicator portals outside inert #root when drawer is open', async () => {
  const ui = await loadUi();
  const dom = installUiGlobals();
  const prevState = ui.useStore.getState();
  const dirty = new Set(['dwg-1']);
  ui.useStore.setState({ isEditMode: true, _dirtyDrawingIds: dirty });
  const rootEl = dom.window.document.getElementById('root')!;
  const root = ui.createRoot(rootEl);
  const updates: Array<{ id: string; patch: any }> = [];
  try {
    await ui.act(async () => {
      root.render(ui.createElement('div', null, [
        ui.createElement(ui.DrawingDetailDrawer, { key: 'drawer', ...drawerProps({ isEditMode: true, canWrite: true }, false, updates) }),
        ui.createElement(ui.UnsavedChangesIndicator, { key: 'unsaved' }),
      ]));
    });
    assert.equal(rootEl.inert, true);
    const saveNowBtn = Array.from(dom.window.document.querySelectorAll('button')).find(b => b.textContent?.includes('Save Now'));
    assert.ok(saveNowBtn, 'Save Now button should be rendered');
    assert.equal(rootEl.contains(saveNowBtn), false, 'Save Now button must be portaled outside inert #root');
  } finally {
    await ui.act(async () => root.unmount());
    ui.useStore.setState({ isEditMode: prevState.isEditMode, _dirtyDrawingIds: prevState._dirtyDrawingIds });
    for (const [key, descriptor] of Object.entries(uiDescriptors)) descriptor ? Object.defineProperty(globalThis, key, descriptor) : Reflect.deleteProperty(globalThis, key);
    uiDom?.window.close();
    uiDom = undefined;
    uiDescriptors = {};
  }
});

test('drawing-id helpers detect existing and in-batch duplicate IDs case-insensitively', async () => {
  const ui = await loadUi();
  const existing = [
    { id: 'dwg-1', customId: '001', drawingNo: 'D-001' },
    { id: 'dwg-2', customId: 'A-10', drawingNo: 'D-002' },
  ];
  assert.equal(ui.findDuplicateCustomId(existing, 'dwg-1', '001'), null);
  assert.equal(ui.findDuplicateCustomId(existing, 'dwg-1', ' a-10 ')?.id, 'dwg-2');
  const bulk = ui.findBulkDuplicateCustomIds(existing, [
    { customId: '001' },
    { customId: 'NEW-1' },
    { customId: ' new-1 ' },
  ]);
  assert.deepEqual(bulk.duplicateInExisting, ['001']);
  assert.deepEqual(bulk.duplicateInBatch, ['new-1']);
});

test('DrawingDetailDrawer disables identity fields outside edit mode or without write access', async () => {
  for (const state of [{ isEditMode: false, canWrite: true }, { isEditMode: true, canWrite: false }]) {
    const f = await uiFixture(state, false);
    try {
      assert.equal(f.dom.window.document.querySelector('[data-testid="drawer-basic-info-lock"]'), null);
      for (const id of ['drawer-custom-id', 'drawer-drawing-no', 'drawer-title']) {
        const input = f.dom.window.document.getElementById(id) as HTMLInputElement;
        assert.equal(input.disabled, true);
      }
    } finally {
      await f.cleanup();
    }
  }
});

async function serverFixture() {
  const temp = await mkdtemp(path.join(tmpdir(), 'pahub-drawing-identity-'));
  const keys = ['PORT', 'PAHUB_DATA_DIR', 'PAPC_DB_PATH', 'API_TOKEN', 'ADMIN_PASSWORD', 'PAHUB_BASIC_AUTH'];
  const old = Object.fromEntries(keys.map(key => [key, process.env[key]]));
  Object.assign(process.env, {
    PORT: '0',
    PAHUB_DATA_DIR: temp,
    PAPC_DB_PATH: path.join(temp, 'papc.db'),
    API_TOKEN: '',
    ADMIN_PASSWORD: '',
    PAHUB_BASIC_AUTH: '',
  });
  const hub = await createHub({ host: '127.0.0.1', middleware: (_req, _res, next) => next() });
  hub.db.exec(await readFile(path.join(ROOT_DIR, 'hub-server/test/fixtures/seed-test-data.sql'), 'utf8'));
  const request = async (url: string, method = 'GET', body?: any) => {
    const response = await fetch('http://127.0.0.1:' + hub.port + url, {
      method,
      headers: { 'Content-Type': 'application/json' },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    assert.equal(response.status, 200, await response.clone().text());
    return await response.json() as any;
  };
  const project = () => request('/api/projects/proj-test-001', 'POST', {});
  const live = () => request('/api/pcf/proj-test-001/dwg-001/data');
  const createPcf = () => request('/api/pcf/proj-test-001/dwg-001/create', 'POST', {});
  const ops = async (operations: any[]) => {
    const { rev } = await live();
    return request('/api/pcf/proj-test-001/dwg-001/ops', 'POST', {
      clientId: 'identity-test',
      baseRev: rev,
      ops: operations,
    });
  };
  return {
    hub,
    request,
    project,
    live,
    createPcf,
    ops,
    cleanup: async () => {
      await hub.close();
      for (const [key, value] of Object.entries(old)) value === undefined ? delete process.env[key] : process.env[key] = value;
      await rm(temp, { recursive: true, force: true });
    },
  };
}

function drawingById(project: any, id = 'dwg-001') {
  return project.drawings.find((item: any) => item.id === id);
}

test('non-PCF drawing identity PATCH persists without creating a PCF', async () => {
  const f = await serverFixture();
  try {
    const original = drawingById(await f.project());
    const saved = await f.request('/api/projects/proj-test-001', 'PATCH', {
      updatedDrawings: [{
        id: original.id,
        changes: {
          customId: '001-EDIT',
          drawingNo: 'D-EDIT-001',
          title: 'Edited identity',
        },
      }],
    });
    assert.equal(saved.verification.ok, true);
    const persisted = drawingById(await f.project());
    assert.equal(persisted.customId, '001-EDIT');
    assert.equal(persisted.drawingNo, 'D-EDIT-001');
    assert.equal(persisted.title, 'Edited identity');
    assert.equal(persisted.hasPcf, false);
    assert.equal((await f.hub.pcf.storage.index('proj-test-001')).length, 0);
  } finally {
    await f.cleanup();
  }
});

test('PCF-linked identity PATCH syncs planNo and planTitle one way and broadcasts', async () => {
  const f = await serverFixture();
  const events: any[] = [];
  const unsubscribe = f.hub.pcf.realtime.bus.subscribe('proj-test-001/dwg-001', event => events.push(event));
  try {
    await f.createPcf();
    await f.ops([{ type: 'comment.add', id: 'comment1', roundIdNew: 'reply1' }]);
    const before = await f.live();
    const saved = await f.request('/api/projects/proj-test-001', 'PATCH', {
      updatedDrawings: [{
        id: 'dwg-001',
        changes: { drawingNo: 'D-SYNC-001', title: 'Synced title' },
      }],
    });
    assert.equal(saved.verification.ok, true);
    const projectDrawing = drawingById(await f.project());
    assert.equal(projectDrawing.drawingNo, 'D-SYNC-001');
    assert.equal(projectDrawing.title, 'Synced title');
    const after = await f.live();
    assert.equal(after.data.project.planNo, 'D-SYNC-001');
    assert.equal(after.data.project.planTitle, 'Synced title');
    assert.equal(after.rev, before.rev + 1);
    assert.equal(after.data.comments[0].id, 'comment1');
    const changed = events.find(event => event.type === 'changed' && event.data.rev === after.rev);
    assert.ok(changed);
    assert.equal(changed.data.rev, after.rev);
  } finally {
    unsubscribe();
    await f.cleanup();
  }
});

test('PCF-linked identity PATCH does not increment PCF rev when identity values are unchanged', async () => {
  const f = await serverFixture();
  try {
    await f.createPcf();
    const before = await f.live();
    const original = drawingById(await f.project());
    await f.request('/api/projects/proj-test-001', 'PATCH', {
      updatedDrawings: [{ id: original.id, changes: { customId: 'CUSTOM-ONLY' } }],
    });
    assert.equal((await f.live()).rev, before.rev);
    await f.request('/api/projects/proj-test-001', 'PATCH', {
      updatedDrawings: [{ id: original.id, changes: { discipline: 'Piping' } }],
    });
    assert.equal((await f.live()).rev, before.rev);
    await f.request('/api/projects/proj-test-001', 'PATCH', {
      updatedDrawings: [{ ...original, customId: 'LEGACY-ROW' }],
    });
    assert.equal((await f.live()).rev, before.rev);
  } finally {
    await f.cleanup();
  }
});

test('combined status and drawing number PATCH advances the round and syncs PCF planNo', async () => {
  const f = await serverFixture();
  try {
    await f.createPcf();
    f.hub.db.prepare("UPDATE drawings SET status='Waiting Reply' WHERE id='dwg-001'").run();
    const saved = await f.request('/api/projects/proj-test-001', 'PATCH', {
      updatedDrawings: [{
        id: 'dwg-001',
        changes: { status: 'Reviewing', drawingNo: 'D-COMBINED-001' },
      }],
    });
    assert.equal(saved.verification.ok, true);
    const projectDrawing = drawingById(await f.project());
    assert.equal(projectDrawing.status, 'Reviewing');
    assert.equal(projectDrawing.currentRound, 'B');
    assert.equal((await f.live()).data.project.currentRound, 2);
    assert.equal((await f.live()).data.project.planNo, 'D-COMBINED-001');
  } finally {
    await f.cleanup();
  }
});

test('PCF planNo and planTitle updates do not overwrite drawing identity', async () => {
  const f = await serverFixture();
  try {
    await f.createPcf();
    const before = drawingById(await f.project());
    await f.ops([
      { type: 'project.set', field: 'planNo', baseRev: 0, value: 'PCF-ONLY-NO' },
      { type: 'project.set', field: 'planTitle', baseRev: 0, value: 'PCF only title' },
    ]);
    const after = drawingById(await f.project());
    assert.equal(after.drawingNo, before.drawingNo);
    assert.equal(after.title, before.title);
  } finally {
    await f.cleanup();
  }
});

test('PATCH rejects duplicate customId within a project and allows unrelated updates when legacy duplicates exist', async () => {
  const f = await serverFixture();
  try {
    const initial = await f.project();
    const dwg1 = drawingById(initial, 'dwg-001');
    const dwg2 = drawingById(initial, 'dwg-002');
    assert.ok(dwg1 && dwg2);

    const dupExistingRes = await fetch('http://127.0.0.1:' + f.hub.port + '/api/projects/proj-test-001', {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        updatedDrawings: [{ id: dwg1.id, changes: { customId: dwg2.customId } }],
      }),
    });
    assert.equal(dupExistingRes.status, 409);
    const dupExistingBody = await dupExistingRes.json() as any;
    assert.equal(dupExistingBody.code, 'DUPLICATE_CUSTOM_ID');
    assert.equal(drawingById(await f.project(), 'dwg-001').customId, dwg1.customId);

    const dupBatchRes = await fetch('http://127.0.0.1:' + f.hub.port + '/api/projects/proj-test-001', {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        updatedDrawings: [
          { id: 'dwg-new-a', changes: { customId: 'BATCH-1', drawingNo: 'D-B1', title: 'Batch 1', status: 'Pending' } },
          { id: 'dwg-new-b', changes: { customId: 'batch-1', drawingNo: 'D-B2', title: 'Batch 2', status: 'Pending' } },
        ],
      }),
    });
    assert.equal(dupBatchRes.status, 409);
    const dupBatchBody = await dupBatchRes.json() as any;
    assert.equal(dupBatchBody.code, 'DUPLICATE_CUSTOM_ID');

    // Simulate legacy pre-existing duplicate customId; unrelated field update must still succeed.
    f.hub.db.prepare('UPDATE drawings SET custom_id=? WHERE id=?').run(dwg2.customId, dwg1.id);
    const unrelatedSaved = await f.request('/api/projects/proj-test-001', 'PATCH', {
      updatedDrawings: [{ id: dwg1.id, changes: { title: 'Updated despite legacy dup' } }],
    });
    assert.equal(unrelatedSaved.verification.ok, true);
    assert.equal(drawingById(await f.project(), 'dwg-001').title, 'Updated despite legacy dup');
  } finally {
    await f.cleanup();
  }
});
