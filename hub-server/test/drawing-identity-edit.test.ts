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

function drawerProps(state: any, hasPcf: boolean, updates: Array<{ id: string; patch: any }>) {
  return {
    drawing: drawing(hasPcf),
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

async function mountDrawer(ui: any, state: { isEditMode: boolean; canWrite: boolean }, hasPcf: boolean) {
  const dom = installUiGlobals();
  const updates: Array<{ id: string; patch: any }> = [];
  const originalState = { isEditMode: ui.useStore.getState().isEditMode };
  ui.useStore.setState({ isEditMode: state.isEditMode });
  const mount = dom.window.document.createElement('div');
  dom.window.document.body.appendChild(mount);
  const root = ui.createRoot(mount);
  let mounted = true;
  try {
    await ui.act(async () => root.render(ui.createElement(ui.DrawingDetailDrawer, drawerProps(state, hasPcf, updates))));
  } catch (error) {
    mounted = false;
    root.unmount();
    ui.useStore.setState(originalState);
    throw error;
  }
  return {
    dom,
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

async function uiFixture(state: { isEditMode: boolean; canWrite: boolean }, hasPcf: boolean) {
  const ui = await loadUi();
  const mounted = await mountDrawer(ui, state, hasPcf);
  return { ui, ...mounted };
}

test('DrawingDetailDrawer edits ID, drawing number and title when writable', async () => {
  const f = await uiFixture({ isEditMode: true, canWrite: true }, false);
  try {
    const fields = ['drawer-custom-id', 'drawer-drawing-no', 'drawer-title'].map(id => f.dom.window.document.getElementById(id) as HTMLInputElement);
    assert.deepEqual(fields.map(input => input.value), ['001', 'D-001', 'Test drawing']);
    for (const input of fields) {
      assert.equal(input.disabled, false);
      assert.equal(input.readOnly, false);
    }
    await f.ui.act(async () => changeValue(f.dom, fields[0], '002'));
    await f.ui.act(async () => changeValue(f.dom, fields[1], 'D-002'));
    await f.ui.act(async () => changeValue(f.dom, fields[2], 'Revised title'));
    assert.deepEqual(f.updates, [
      { id: 'dwg-1', patch: { customId: '002' } },
      { id: 'dwg-1', patch: { drawingNo: 'D-002' } },
      { id: 'dwg-1', patch: { title: 'Revised title' } },
    ]);
  } finally {
    await f.cleanup();
  }
});

test('DrawingDetailDrawer keeps identity fields editable for PCF drawings and protects PCF-owned fields', async () => {
  const f = await uiFixture({ isEditMode: true, canWrite: true }, true);
  try {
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

test('DrawingDetailDrawer disables identity fields outside edit mode or without write access', async () => {
  for (const state of [{ isEditMode: false, canWrite: true }, { isEditMode: true, canWrite: false }]) {
    const f = await uiFixture(state, false);
    try {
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
