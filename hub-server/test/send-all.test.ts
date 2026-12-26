import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readFile, writeFile, rm, readdir } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { inflateRawSync } from 'node:zlib';
import { DatabaseSync } from 'node:sqlite';
import { createHub } from '../src/app.ts';
import { ROOT_DIR } from '../src/config.ts';
import { parseHTML } from '../src/pcf-storage.ts';
import { createZip, createZipAsync, crc32 } from '../src/zip.ts';
import { PcfStorage } from '../src/pcf-storage.ts';
import { openDatabase, migrationSql } from '../src/database.ts';
import { importData } from '../src/importer.ts';
import { normalizeLegacySql } from '../src/import-legacy.ts';
import { createApiClient } from '../../services/api/apiClient';
import { createProjectsApi } from '../../services/api/projectsApi';
import { build } from 'esbuild';
import { JSDOM } from 'jsdom';
import { MessageChannel } from 'node:worker_threads';
import type { Project } from '../../types';

function unzip(buffer: Buffer) {
  const result = new Map<string, Buffer>(); let offset = 0;
  while (buffer.readUInt32LE(offset) === 0x04034b50) {
    assert.ok(buffer.readUInt16LE(offset + 6) & 0x0800, 'UTF-8 flag bit 11');
    assert.equal(buffer.readUInt16LE(offset + 8), 8);
    const size = buffer.readUInt32LE(offset + 18), nameSize = buffer.readUInt16LE(offset + 26), extra = buffer.readUInt16LE(offset + 28);
    const name = buffer.subarray(offset + 30, offset + 30 + nameSize).toString('utf8'), start = offset + 30 + nameSize + extra;
    const data = inflateRawSync(buffer.subarray(start, start + size));
    assert.equal(crc32(data), buffer.readUInt32LE(offset + 14));
    assert.equal(data.length, buffer.readUInt32LE(offset + 22));
    result.set(name, data); offset = start + size;
  }
  let count = 0;
  while (buffer.readUInt32LE(offset) === 0x02014b50) {
    assert.ok(buffer.readUInt16LE(offset + 8) & 0x0800);
    offset += 46 + buffer.readUInt16LE(offset + 28) + buffer.readUInt16LE(offset + 30) + buffer.readUInt16LE(offset + 32); count++;
  }
  assert.equal(buffer.readUInt32LE(offset), 0x06054b50); assert.equal(count, result.size);
  return result;
}
function csv(text: string) {
  const rows: string[][] = []; let row: string[] = [], cell = '', quoted = false;
  for (let i = 0; i < text.length; i++) {
    const c = text[i]; if (c === '"') { if (quoted && text[i + 1] === '"') { cell += '"'; i++; } else quoted = !quoted; }
    else if (c === ',' && !quoted) { row.push(cell); cell = ''; }
    else if (c === '\n' && !quoted) { row.push(cell.replace(/\r$/, '')); rows.push(row); row = []; cell = ''; }
    else cell += c;
  }
  const header = rows.shift()!;
  return rows.map(values => Object.fromEntries(header.map((key, i) => [key, values[i]])));
}

test('ZIP CRC32 matches the standard check value', () => {
  assert.equal(crc32(Buffer.from('123456789')), 0xcbf43926);
});

type TrackerUiOptions = {
  project: any;
  extraProjects?: any[];
  tracker: any;
  storage?: Record<string, string>;
  session?: any;
  isEditMode?: boolean;
  confirm?: (message: string, store: any) => boolean;
  saveProject?: (projectId: string, store: any) => Promise<boolean>;
  refreshDrawingsPreservingDirty?: (projectId: string, ids: string[], store: any) => Promise<number>;
  fetch: (url: string, init: RequestInit | undefined, body: any) => Promise<Response> | Response;
  state?: Record<string, any>;
};
let trackerUiSource: Promise<string> | undefined;
function getTrackerUiSource() {
  trackerUiSource ||= build({
    stdin: { contents: "export { ReviewTracker } from './components/ReviewTracker'; export { useStore } from './store'; export { act, createElement } from 'react'; export { createRoot } from 'react-dom/client';", resolveDir: ROOT_DIR, loader: 'tsx' },
    bundle: true, write: false, format: 'esm', platform: 'browser', define: { 'import.meta.env': '{}' },
  }).then(result => Buffer.from(result.outputFiles[0].contents).toString('base64'));
  return trackerUiSource;
}
function makeProject(id: string, drawings: any[], reviewers = [{ id: 'Engineer', name: 'Engineer' }]) {
  return {
    id, name: id, drawings,
    conf: { reviewers, disciplineDefaults: {}, holidays: [], roundACycle: 5, otherRoundsCycle: 5 },
  };
}
function makeDrawing(id: string, rev = 'rev-' + id) {
  return {
    id, customId: id, drawingNo: id, title: id, discipline: 'Structure', assignees: ['Engineer'],
    status: 'Reviewing', currentRound: 'A', version: 'A', manualCommentsCount: 0, manualOpenCommentsCount: 0,
    logs: [], remarks: [], statusHistory: [], rev,
  };
}
function makeReceipt(rows: any[], approved = new Set<string>()) {
  return {
    success: true,
    drawings: rows.map(row => ({ ...makeDrawing(row.id, row.rev + '-sent'), status: row.approved || approved.has(row.id) ? 'Approved' : 'Waiting Reply', currentRound: row.currentRound })),
    reviewTracker: Object.fromEntries(rows.map(row => [row.id, { Engineer: { done: 0 }, ...(row.approved ? { __approved__: { done: 0 } } : {}) }])) as any,
  };
}
async function withTrackerUi(options: TrackerUiOptions, run: (ui: { dom: JSDOM; useStore: any; act: any; confirmations: string[]; alerts: string[] }) => Promise<void>) {
  const dom = new JSDOM('<div id="root"></div>', { url: 'http://localhost' });
  const channels: MessageChannel[] = [];
  const globals = {
    window: dom.window, document: dom.window.document, localStorage: dom.window.localStorage, IS_REACT_ACT_ENVIRONMENT: true,
    MessageChannel: class extends MessageChannel {
      constructor() { super(); channels.push(this); }
    },
  };
  const descriptors = Object.fromEntries(Object.keys(globals).map(key => [key, Object.getOwnPropertyDescriptor(globalThis, key)]));
  const originalFetch = globalThis.fetch, originalAlert = Object.getOwnPropertyDescriptor(globalThis, 'alert');
  let root: any, reactAct: any;
  const confirmations: string[] = [], alerts: string[] = [];
  try {
    for (const [key, value] of Object.entries(globals)) Object.defineProperty(globalThis, key, { value, configurable: true, writable: true });
    for (const [key, value] of Object.entries(options.storage || {})) dom.window.localStorage.setItem(key, value);
    const source = await getTrackerUiSource();
    const ui = await import('data:text/javascript;base64,' + source);
    const { ReviewTracker, useStore, act, createElement, createRoot } = ui;
    reactAct = act;
    dom.window.confirm = (message?: string) => {
      const text = message || '';
      confirmations.push(text);
      return options.confirm ? options.confirm(text, useStore) : true;
    };
    Object.defineProperty(globalThis, 'alert', { value: (message: string) => { alerts.push(String(message)); }, configurable: true });
    dom.window.alert = (message: string) => { alerts.push(String(message)); };
    dom.window.HTMLAnchorElement.prototype.click = () => {};
    globalThis.fetch = async (input: any, init?: RequestInit) => {
      let body: any;
      try { body = init?.body ? JSON.parse(String(init.body)) : undefined; } catch { body = undefined; }
      return await options.fetch(String(input), init, body);
    };
    useStore.setState({
      activeProjectId: options.project.id,
      isEditMode: options.isEditMode ?? true,
      session: options.session ?? null,
      data: { ...useStore.getState().data, projects: [options.project, ...(options.extraProjects || [])] },
      reviewTracker: options.tracker,
      trackerWrites: {},
      _dirtyDrawingIds: new Set(),
      _dirtyDrawingFields: {},
      _dirtyDrawingBase: {},
      _dirtyTracker: false,
      _dirtyTrackerDrawingIds: new Set(),
      loadReviewTracker: async () => {},
      saveProject: options.saveProject ? (projectId: string) => options.saveProject!(projectId, useStore) : (async () => true),
      refreshDrawingsPreservingDirty: options.refreshDrawingsPreservingDirty ? (projectId: string, ids: string[]) => options.refreshDrawingsPreservingDirty!(projectId, ids, useStore) : (async () => 0),
      ...(options.state || {}),
    });
    root = createRoot(dom.window.document.getElementById('root'));
    await act(async () => root.render(createElement(ReviewTracker)));
    await run({ dom, useStore, act, confirmations, alerts });
  } finally {
    try {
      if (root) await reactAct(async () => root.unmount());
    } finally {
      for (const channel of channels) { channel.port1.close(); channel.port2.close(); }
    }
    globalThis.fetch = originalFetch;
    for (const [key, descriptor] of Object.entries({ ...descriptors, alert: originalAlert })) {
      if (descriptor) Object.defineProperty(globalThis, key, descriptor); else Reflect.deleteProperty(globalThis, key);
    }
    dom.window.close();
  }
}
function findButton(dom: JSDOM, text: string) {
  return Array.from(dom.window.document.querySelectorAll('button')).find(button => button.textContent?.includes(text));
}

test('Send All uses tracker APR only, posts one versioned batch, and re-downloads the same archive', async () => {
  const project = makeProject('manual-only', [makeDrawing('with-apr', 'rev-1'), makeDrawing('without-apr', 'rev-2')]);
  let saveCalls = 0, indexCalls = 0, sendAllCalls = 0, exportCalls = 0, packed = false;
  const exportBatches: string[] = [];
  let postBatchId = '', sentPayload: any;
  await withTrackerUi({
    project,
    tracker: {
      'with-apr': { Engineer: { done: 1, doneAt: '2026-12-26T00:00:00.000Z' }, __approved__: { done: 1 } },
      'without-apr': { Engineer: { done: 1, doneAt: '2026-12-26T00:00:00.000Z' } },
    } as any,
    state: {
      _dirtyDrawingIds: new Set(['with-apr']), _dirtyTracker: true, _dirtyTrackerDrawingIds: new Set(['with-apr']),
    },
    saveProject: async (_projectId, store) => {
      saveCalls++;
      store.setState({ _dirtyDrawingIds: new Set(), _dirtyTracker: false, _dirtyTrackerDrawingIds: new Set() });
      return true;
    },
    fetch: async (url, init, body) => {
      if (url.endsWith('/index')) {
        indexCalls++;
        assert.equal(saveCalls, 1, 'dirty tracker/drawing state is saved before counting PCF files');
        return Response.json([{ drawing_id: 'with-apr' }, { drawing_id: 'without-apr' }]);
      }
      if (url.endsWith('/api/projects/manual-only/send-all')) {
        sendAllCalls++;
        assert.equal(init?.method, 'POST');
        assert.equal(saveCalls, 1);
        assert.equal(indexCalls, 1);
        assert.match(body.batchId, /^[0-9a-f-]{36}$/i);
        assert.deepEqual(body.rows, [
          { id: 'with-apr', rev: 'rev-1', currentRound: 'A', approved: true },
          { id: 'without-apr', rev: 'rev-2', currentRound: 'A', approved: false },
        ]);
        postBatchId = body.batchId;
        sentPayload = body;
        return Response.json(makeReceipt(body.rows));
      }
      if (url.endsWith('/exports/batch')) {
        exportCalls++;
        assert.ok(postBatchId, 'ZIP requested only after the Send All receipt succeeds');
        assert.equal(body.batchId, postBatchId);
        assert.deepEqual(body.drawingIds, ['with-apr', 'without-apr']);
        exportBatches.push(body.batchId);
        packed = true;
        return new Response(new Blob(['zip']), { headers: { 'Content-Disposition': 'attachment; filename="test.zip"' } });
      }
      assert.fail('Unexpected request: ' + url + ' ' + (init?.method || 'GET'));
    },
  }, async ({ dom, useStore, act, confirmations }) => {
    assert.equal(Array.from(dom.window.document.querySelectorAll('button')).some(button => button.textContent?.includes('Import Builder Replies')), false);
    const send = findButton(dom, 'Send All');
    assert.ok(send);
    await act(async () => { send.click(); });
    assert.equal(indexCalls, 1);
    assert.equal(sendAllCalls, 1);
    assert.equal(saveCalls, 1);
    assert.equal(exportCalls, 1);
    assert.equal(packed, true);
    assert.equal(confirmations.length, 1);
    assert.match(confirmations[0], /• 1 → Approved/);
    assert.match(confirmations[0], /• 1 → Waiting Reply/);
    assert.match(confirmations[0], /builder PCF archive for 2 drawing\(s\)/);
    assert.match(confirmations[0], /2\/100 limit/);
    const state = useStore.getState();
    assert.deepEqual(state.data.projects[0].drawings.map((drawing: any) => drawing.status), ['Approved', 'Waiting Reply']);
    assert.deepEqual(state.data.projects[0].drawings.map((drawing: any) => drawing.rev), ['rev-1-sent', 'rev-2-sent']);
    assert.equal(state.reviewTracker['with-apr'].Engineer.done, 0);
    assert.equal(state.reviewTracker['with-apr'].__approved__.done, 0);
    assert.equal(state.reviewTracker['without-apr'].Engineer.done, 0);
    assert.equal('approval' in state, false);
    const again = findButton(dom, 'Download Again');
    assert.ok(again);
    await act(async () => { again!.click(); });
    assert.equal(exportCalls, 2);
    assert.equal(sendAllCalls, 1);
    assert.deepEqual(exportBatches, [postBatchId, postBatchId]);
    assert.equal(sentPayload.batchId, postBatchId);
  });
});
function tick() {
  return new Promise(resolve => setTimeout(resolve, 0));
}

test('R3 UI blocks more than 100 drawings before any request and permits manual deselection without splitting', async () => {
  const drawings = Array.from({ length: 101 }, (_, index) => makeDrawing('ready-' + index, 'rev-' + index));
  const project = makeProject('cap-project', drawings);
  const tracker = Object.fromEntries(drawings.map(drawing => [drawing.id, { Engineer: { done: 1 } }])) as any;
  const sends: any[] = [], exports: any[] = [];
  let indexCalls = 0;
  await withTrackerUi({
    project,
    tracker,
    fetch: async (url, _init, body) => {
      if (url.endsWith('/index')) {
        indexCalls++;
        return Response.json(drawings.map(drawing => ({ drawing_id: drawing.id })));
      }
      if (url.endsWith('/api/projects/cap-project/send-all')) {
        sends.push(body);
        return Response.json(makeReceipt(body.rows));
      }
      if (url.endsWith('/exports/batch')) {
        exports.push(body);
        return new Response(new Blob(['zip']), { headers: { 'Content-Disposition': 'attachment; filename="cap.zip"' } });
      }
      assert.fail('Unexpected request: ' + url);
    },
  }, async ({ dom, act }) => {
    assert.match(dom.window.document.body.textContent || '', /101 \/ 100 selected/);
    assert.equal(findButton(dom, 'Send All')!.disabled, true);
    const warning = dom.window.document.querySelector('[role="alert"]');
    assert.match(warning?.textContent || '', /Limit is 100 drawings per batch/);
    assert.match(warning?.textContent || '', /Narrow the filter or uncheck drawings/);
    assert.match(warning?.textContent || '', /never split automatically/);
    const boxes = Array.from(dom.window.document.querySelectorAll('input[type="checkbox"]')) as HTMLInputElement[];
    assert.equal(boxes.length, 101);
    await act(async () => { boxes[0].click(); });
    assert.match(dom.window.document.body.textContent || '', /100 \/ 100 selected/);
    assert.equal(findButton(dom, 'Send All')!.disabled, false);
    assert.equal(indexCalls, 0, 'over-limit attempt never starts the send flow');
    assert.equal(sends.length, 0);
    await act(async () => { findButton(dom, 'Send All')!.click(); });
    assert.equal(sends.length, 1);
    assert.equal(sends[0].rows.length, 100);
    assert.equal(sends[0].rows.some((row: any) => row.id === 'ready-0'), false);
    assert.equal(exports.length, 1);
    assert.deepEqual(exports[0].drawingIds, sends[0].rows.map((row: any) => row.id));
    assert.equal(exports[0].batchId, sends[0].batchId);
  });
});

test('R1 UI cancels when a sign-off is retracted while the PCF index request is pending', async () => {
  const project = makeProject('retract-project', [makeDrawing('d1', 'rev-1')]);
  let resolveIndex!: (response: Response) => void;
  let indexCalls = 0, sendCalls = 0, exportCalls = 0;
  await withTrackerUi({
    project,
    tracker: { d1: { Engineer: { done: 1 } } } as any,
    fetch: (url, _init, body) => {
      if (url.endsWith('/index')) {
        indexCalls++;
        return new Promise<Response>(resolve => { resolveIndex = resolve; });
      }
      if (url.endsWith('/api/projects/retract-project/send-all')) {
        sendCalls++;
        return Response.json(makeReceipt(body.rows));
      }
      if (url.endsWith('/exports/batch')) {
        exportCalls++;
        return new Response(new Blob(['zip']), { headers: { 'Content-Disposition': 'attachment; filename="retract.zip"' } });
      }
      assert.fail('Unexpected request: ' + url);
    },
  }, async ({ dom, useStore, act, confirmations }) => {
    await act(async () => { findButton(dom, 'Send All')!.click(); await tick(); });
    assert.equal(indexCalls, 1);
    await act(async () => {
      useStore.setState((state: any) => ({ reviewTracker: { ...state.reviewTracker, d1: { Engineer: { done: 0 } } } }));
    });
    await act(async () => {
      resolveIndex(Response.json([{ drawing_id: 'd1' }]));
      await tick();
    });
    assert.equal(confirmations.length, 0);
    assert.equal(sendCalls, 0);
    assert.equal(exportCalls, 0);
    assert.match(dom.window.document.querySelector('[role="alert"]')?.textContent || '', /Ready drawings changed while checking/);
    const state = useStore.getState();
    assert.equal(state.data.projects[0].drawings[0].status, 'Reviewing');
    assert.equal(state.reviewTracker.d1.Engineer.done, 0);
  });
});

test('R1 UI aborts cleanly when the active project changes during the PCF index request', async () => {
  const first = makeProject('first-project', [makeDrawing('a1', 'rev-a1')]);
  const second = makeProject('second-project', [makeDrawing('b1', 'rev-b1')]);
  let resolveIndex!: (response: Response) => void;
  let sendCalls = 0, exportCalls = 0;
  await withTrackerUi({
    project: first,
    extraProjects: [second],
    tracker: { a1: { Engineer: { done: 1 } }, b1: { Engineer: { done: 0 } } } as any,
    fetch: (url, _init, body) => {
      if (url.endsWith('/index')) return new Promise<Response>(resolve => { resolveIndex = resolve; });
      if (url.endsWith('/send-all')) {
        sendCalls++;
        return Response.json(makeReceipt(body.rows));
      }
      if (url.endsWith('/exports/batch')) {
        exportCalls++;
        return new Response(new Blob(['zip']));
      }
      assert.fail('Unexpected request: ' + url);
    },
  }, async ({ dom, useStore, act, confirmations }) => {
    await act(async () => { findButton(dom, 'Send All')!.click(); await tick(); });
    await act(async () => { useStore.setState({ activeProjectId: 'second-project' }); });
    await act(async () => { resolveIndex(Response.json([{ drawing_id: 'a1' }])); await tick(); });
    assert.equal(confirmations.length, 0);
    assert.equal(sendCalls, 0);
    assert.equal(exportCalls, 0);
    const state = useStore.getState();
    assert.equal(state.data.projects[0].drawings[0].status, 'Reviewing');
    assert.equal(state.data.projects[1].drawings[0].status, 'Reviewing');
  });
});

test('R1 UI re-reads the store after confirmation and aborts if APR changes', async () => {
  const project = makeProject('confirm-project', [makeDrawing('d1', 'rev-1')]);
  let sendCalls = 0, exportCalls = 0;
  await withTrackerUi({
    project,
    tracker: { d1: { Engineer: { done: 1 } } } as any,
    confirm: (_message, store) => {
      store.setState((state: any) => ({
        reviewTracker: { ...state.reviewTracker, d1: { Engineer: { done: 1 }, __approved__: { done: 1 } } },
      }));
      return true;
    },
    fetch: (url, _init, body) => {
      if (url.endsWith('/index')) return Response.json([{ drawing_id: 'd1' }]);
      if (url.endsWith('/send-all')) {
        sendCalls++;
        return Response.json(makeReceipt(body.rows));
      }
      if (url.endsWith('/exports/batch')) {
        exportCalls++;
        return new Response(new Blob(['zip']));
      }
      assert.fail('Unexpected request: ' + url);
    },
  }, async ({ dom, useStore, act, confirmations }) => {
    await act(async () => { findButton(dom, 'Send All')!.click(); });
    assert.equal(confirmations.length, 1);
    assert.equal(sendCalls, 0);
    assert.equal(exportCalls, 0);
    assert.match(dom.window.document.querySelector('[role="alert"]')?.textContent || '', /changed after confirmation/);
    assert.equal(useStore.getState().data.projects[0].drawings[0].status, 'Reviewing');
  });
});

test('R1 UI keeps a failed pending batch and retries the exact same batch ID', async () => {
  const project = makeProject('retry-project', [makeDrawing('d1', 'rev-1')]);
  const sendBodies: any[] = [], exportBodies: any[] = [];
  await withTrackerUi({
    project,
    tracker: { d1: { Engineer: { done: 1 } } } as any,
    fetch: async (url, _init, body) => {
      if (url.endsWith('/index')) return Response.json([{ drawing_id: 'd1' }]);
      if (url.endsWith('/api/projects/retry-project/send-all')) {
        sendBodies.push(body);
        if (sendBodies.length === 1) return Response.json({ error: 'temporary outage' }, { status: 503 });
        return Response.json(makeReceipt(body.rows));
      }
      if (url.endsWith('/exports/batch')) {
        exportBodies.push(body);
        return new Response(new Blob(['zip']), { headers: { 'Content-Disposition': 'attachment; filename="retry.zip"' } });
      }
      assert.fail('Unexpected request: ' + url);
    },
  }, async ({ dom, useStore, act }) => {
    await act(async () => { findButton(dom, 'Send All')!.click(); });
    assert.equal(sendBodies.length, 1);
    assert.equal(exportBodies.length, 0);
    const stored = JSON.parse(dom.window.localStorage.getItem('pahub.lastSendBatch.retry-project') || 'null');
    assert.equal(stored.state, 'pending');
    assert.equal(stored.batchId, sendBodies[0].batchId);
    assert.deepEqual(stored.rows, sendBodies[0].rows);
    assert.equal(useStore.getState().data.projects[0].drawings[0].status, 'Reviewing');
    assert.equal(useStore.getState().reviewTracker.d1.Engineer.done, 1);
    await act(async () => { findButton(dom, 'Retry Send')!.click(); });
    assert.equal(sendBodies.length, 2);
    assert.equal(sendBodies[1].batchId, sendBodies[0].batchId);
    assert.deepEqual(sendBodies[1].rows, sendBodies[0].rows);
    assert.equal(exportBodies.length, 1);
    assert.equal(exportBodies[0].batchId, sendBodies[0].batchId);
    assert.equal(useStore.getState().data.projects[0].drawings[0].status, 'Waiting Reply');
    assert.ok(findButton(dom, 'Download Again'));
  });
});

test('R1 UI restores a pending batch after reload and reuses its saved request', async () => {
  const project = makeProject('reload-project', [makeDrawing('d1', 'rev-1')]);
  const batchId = randomUUID();
  const rows = [{ id: 'd1', rev: 'rev-1', currentRound: 'A', approved: false }];
  const sends: any[] = [], exports: any[] = [];
  await withTrackerUi({
    project,
    tracker: { d1: { Engineer: { done: 1 } } } as any,
    storage: {
      'pahub.lastSendBatch.reload-project': JSON.stringify({
        version: 2, projectId: 'reload-project', drawingIds: ['d1'], batchId, rows, state: 'pending',
      }),
    },
    fetch: async (url, _init, body) => {
      if (url.endsWith('/reload-project/send-all')) {
        sends.push(body);
        return Response.json(makeReceipt(body.rows));
      }
      if (url.endsWith('/exports/batch')) {
        exports.push(body);
        return new Response(new Blob(['zip']));
      }
      assert.fail('Unexpected request before retry: ' + url);
    },
  }, async ({ dom, act }) => {
    const retry = findButton(dom, 'Retry Send');
    assert.ok(retry, 'pending batch is shown after page reload');
    assert.equal(findButton(dom, 'Send All')!.disabled, true);
    await act(async () => { retry!.click(); });
    assert.equal(sends.length, 1);
    assert.equal(sends[0].batchId, batchId);
    assert.deepEqual(sends[0].rows, rows);
    assert.equal(exports.length, 1);
    assert.equal(exports[0].batchId, batchId);
  });
});

test('R3 UI never resumes legacy needsSave or malformed version-2 batches', async () => {
  const project = makeProject('legacy-project', [makeDrawing('d1', 'rev-1')]);
  const oldBatchId = randomUUID();
  const newBatchIds: string[] = [];
  const oldNeedsSave = { projectId: 'legacy-project', drawingIds: ['d1'], batchId: oldBatchId, needsSave: true, expected: [] };
  await withTrackerUi({
    project,
    tracker: { d1: { Engineer: { done: 1 } } } as any,
    storage: { 'pahub.lastSendBatch.legacy-project': JSON.stringify(oldNeedsSave) },
    fetch: async (url, _init, body) => {
      if (url.endsWith('/index')) return Response.json([{ drawing_id: 'd1' }]);
      if (url.endsWith('/send-all')) {
        newBatchIds.push(body.batchId);
        return Response.json(makeReceipt(body.rows));
      }
      if (url.endsWith('/exports/batch')) return new Response(new Blob(['zip']));
      assert.fail('Unexpected request: ' + url);
    },
  }, async ({ dom, act }) => {
    assert.equal(findButton(dom, 'Retry Send'), undefined);
    assert.equal(findButton(dom, 'Finish Send'), undefined);
    await act(async () => { findButton(dom, 'Send All')!.click(); });
    assert.equal(newBatchIds.length, 1);
    assert.notEqual(newBatchIds[0], oldBatchId);
  });
  const malformedVersion2 = {
    version: 2, projectId: 'legacy-project', drawingIds: ['d1'], batchId: oldBatchId, state: 'pending', needsSave: true, expected: [],
  };
  await withTrackerUi({
    project,
    tracker: { d1: { Engineer: { done: 1 } } } as any,
    storage: { 'pahub.lastSendBatch.legacy-project': JSON.stringify(malformedVersion2) },
    fetch: async () => assert.fail('Malformed batch must not issue a request'),
  }, async ({ dom }) => {
    assert.equal(findButton(dom, 'Retry Send'), undefined);
    assert.equal(findButton(dom, 'Send All')!.disabled, false);
  });
});

test('R1 UI merges matching-rev receipts around dirty edits and refreshes newer local revisions', async () => {
  const project = makeProject('merge-project', [makeDrawing('same-rev', 'rev-1'), makeDrawing('newer-rev', 'rev-2')]);
  let resolveSend!: (response: Response) => void;
  let sentBody: any;
  const order: string[] = [];
  const refreshedIds: string[][] = [];
  await withTrackerUi({
    project,
    tracker: {
      'same-rev': { Engineer: { done: 1 } },
      'newer-rev': { Engineer: { done: 1 } },
    } as any,
    refreshDrawingsPreservingDirty: async (projectId, ids, store) => {
      order.push('refresh');
      refreshedIds.push(ids);
      store.setState((state: any) => ({
        data: {
          ...state.data,
          projects: state.data.projects.map((item: any) => item.id !== projectId ? item : {
            ...item,
            drawings: item.drawings.map((drawing: any) => drawing.id === 'newer-rev'
              ? { ...drawing, status: 'Approved', rev: 'rev-newer', title: 'Newer server copy' }
              : drawing),
          }),
        },
        reviewTracker: { ...state.reviewTracker, 'newer-rev': { Engineer: { done: 0 } } },
      }));
      return 1;
    },
    fetch: async (url, _init, body) => {
      if (url.endsWith('/index')) return Response.json([{ drawing_id: 'same-rev' }, { drawing_id: 'newer-rev' }]);
      if (url.endsWith('/send-all')) {
        order.push('send');
        sentBody = body;
        return new Promise<Response>(resolve => { resolveSend = resolve; });
      }
      if (url.endsWith('/exports/batch')) {
        order.push('export');
        return new Response(new Blob(['zip']));
      }
      assert.fail('Unexpected request: ' + url);
    },
  }, async ({ dom, useStore, act }) => {
    await act(async () => { findButton(dom, 'Send All')!.click(); await tick(); });
    assert.ok(sentBody);
    await act(async () => {
      useStore.getState().updateDrawing('same-rev', { title: 'Local edit during send' });
      useStore.setState((state: any) => ({
        data: {
          ...state.data,
          projects: state.data.projects.map((item: any) => ({ ...item, drawings: item.drawings.map((drawing: any) => drawing.id === 'newer-rev' ? { ...drawing, rev: 'rev-newer', title: 'Newer server copy' } : drawing) })),
        },
      }));
    });
    await act(async () => {
      resolveSend(Response.json(makeReceipt(sentBody.rows)));
      await tick();
      await tick();
    });
    assert.deepEqual(order, ['send', 'refresh', 'export']);
    assert.deepEqual(refreshedIds, [['newer-rev']]);
    const state = useStore.getState();
    const drawings = state.data.projects[0].drawings;
    const same = drawings.find((drawing: any) => drawing.id === 'same-rev');
    const newer = drawings.find((drawing: any) => drawing.id === 'newer-rev');
    assert.equal(same.status, 'Waiting Reply');
    assert.equal(same.rev, 'rev-1-sent');
    assert.equal(same.title, 'Local edit during send');
    assert.equal(state._dirtyDrawingIds.has('same-rev'), true);
    assert.equal(newer.status, 'Approved');
    assert.equal(newer.rev, 'rev-newer');
    assert.equal(newer.title, 'Newer server copy');
    assert.equal(state.reviewTracker['same-rev'].Engineer.done, 0);
  });
});

test('R1 UI skips receipt merge, tracker changes, and download when the active project switches during POST', async () => {
  const first = makeProject('send-project', [makeDrawing('a1', 'rev-a1')]);
  const second = makeProject('other-project', [makeDrawing('b1', 'rev-b1')]);
  let resolveSend!: (response: Response) => void;
  let sentBody: any;
  let exportCalls = 0;
  await withTrackerUi({
    project: first,
    extraProjects: [second],
    tracker: { a1: { Engineer: { done: 1 } }, b1: { Engineer: { done: 1 } } } as any,
    fetch: (url, _init, body) => {
      if (url.endsWith('/index')) return Response.json([{ drawing_id: 'a1' }]);
      if (url.endsWith('/send-all')) {
        sentBody = body;
        return new Promise<Response>(resolve => { resolveSend = resolve; });
      }
      if (url.endsWith('/exports/batch')) {
        exportCalls++;
        return new Response(new Blob(['zip']));
      }
      assert.fail('Unexpected request: ' + url);
    },
  }, async ({ dom, useStore, act }) => {
    await act(async () => { findButton(dom, 'Send All')!.click(); await tick(); });
    assert.ok(sentBody);
    await act(async () => { useStore.setState({ activeProjectId: 'other-project' }); });
    await act(async () => {
      resolveSend(Response.json(makeReceipt(sentBody.rows)));
      await tick();
      await tick();
    });
    assert.equal(exportCalls, 0);
    const state = useStore.getState();
    assert.equal(state.data.projects.find((project: any) => project.id === 'send-project').drawings[0].status, 'Reviewing');
    assert.equal(state.data.projects.find((project: any) => project.id === 'other-project').drawings[0].status, 'Reviewing');
    assert.equal(state.reviewTracker.a1.Engineer.done, 1);
    assert.equal(state.reviewTracker.b1.Engineer.done, 1);
    const stored = JSON.parse(dom.window.localStorage.getItem('pahub.lastSendBatch.send-project') || 'null');
    assert.equal(stored.state, 'committed');
    assert.equal(stored.batchId, sentBody.batchId);
  });
});

test('R1 UI refreshes affected rows on a 409 conflict and clears the stale pending batch', async () => {
  const project = makeProject('conflict-project', [makeDrawing('d1', 'rev-1')]);
  const refreshed: string[][] = [];
  let exportCalls = 0;
  await withTrackerUi({
    project,
    tracker: { d1: { Engineer: { done: 1 } } } as any,
    refreshDrawingsPreservingDirty: async (_projectId, ids, store) => {
      refreshed.push(ids);
      store.setState({ reviewTracker: { d1: { Engineer: { done: 0 } } } });
      return 1;
    },
    fetch: async (url) => {
      if (url.endsWith('/index')) return Response.json([{ drawing_id: 'd1' }]);
      if (url.endsWith('/send-all')) {
        return Response.json({
          error: 'Send All conflicts with the current review state.',
          code: 'SEND_ALL_CONFLICT',
          conflicts: [{ id: 'd1', customId: 'D-1', fields: ['signoff'] }],
        }, { status: 409 });
      }
      if (url.endsWith('/exports/batch')) {
        exportCalls++;
        return new Response(new Blob(['zip']));
      }
      assert.fail('Unexpected request: ' + url);
    },
  }, async ({ dom, useStore, act }) => {
    await act(async () => { findButton(dom, 'Send All')!.click(); });
    assert.deepEqual(refreshed, [['d1']]);
    assert.equal(exportCalls, 0);
    assert.equal(dom.window.localStorage.getItem('pahub.lastSendBatch.conflict-project'), null);
    assert.equal(findButton(dom, 'Retry Send'), undefined);
    assert.match(dom.window.document.querySelector('[role="alert"]')?.textContent || '', /Refreshing the affected drawings/);
    assert.equal(useStore.getState().data.projects[0].drawings[0].status, 'Reviewing');
    assert.equal(useStore.getState().reviewTracker.d1.Engineer.done, 0);
  });
});

test('R1 UI does not let another KJX account reuse or clear a pending batch', async () => {
  const project = makeProject('kjx-project', [makeDrawing('d1', 'rev-1')]);
  const batchId = randomUUID();
  const pending = {
    version: 2, projectId: 'kjx-project', drawingIds: ['d1'], batchId,
    rows: [{ id: 'd1', rev: 'rev-1', currentRound: 'A', approved: false }],
    state: 'pending', actorId: 'alice',
  };
  const storageKey = 'pahub.lastSendBatch.kjx-project';
  await withTrackerUi({
    project,
    tracker: { d1: { Engineer: { done: 1 } } } as any,
    session: {
      mode: 'kjx', admin: true, requiresPassword: false, permissions: ['drawing.update'],
      user: { id: 'bob', username: 'bob', name: 'Bob', title: null, disciplines: [], role: 'manager' },
    },
    isEditMode: true,
    storage: { [storageKey]: JSON.stringify(pending) },
    fetch: async () => assert.fail('Other account must not replay the pending batch'),
  }, async ({ dom }) => {
    assert.equal(findButton(dom, 'Retry Send'), undefined);
    const send = findButton(dom, 'Send All');
    assert.ok(send);
    assert.equal(send!.disabled, false, 'another account is not locked out by a foreign pending batch');
    assert.deepEqual(JSON.parse(dom.window.localStorage.getItem(storageKey) || 'null'), pending);
  });
});

test('Send All authenticated batch ZIP, latest rev, skipped/collision manifest, idempotency, project validation and atomic rollback', async () => {
  const temp = await mkdtemp(path.join(tmpdir(), 'pahub-send-all-'));
  const keys = ['PORT','PAHUB_DATA_DIR','PAPC_DB_PATH','API_TOKEN','ADMIN_PASSWORD'];
  const old = Object.fromEntries(keys.map(k => [k, process.env[k]]));
  Object.assign(process.env, { PORT: '0', PAHUB_DATA_DIR: temp, PAPC_DB_PATH: path.join(temp, 'papc.db'), API_TOKEN: 'send-all-token', ADMIN_PASSWORD: 'send-all-admin' });
  let hub: Awaited<ReturnType<typeof createHub>> | undefined;
  try {
    hub = await createHub(); const db = hub.db;
    db.exec(await readFile(path.join(ROOT_DIR, 'hub-server/test/fixtures/seed-test-data.sql'), 'utf8'));
    const p = 'proj-test-001', origin = 'http://127.0.0.1:' + hub.port;
    const api = async (route: string, body?: any, auth = true) => fetch(origin + '/api/pcf/' + p + '/' + route, { method: body ? 'POST' : 'GET', headers: { 'Content-Type': 'application/json', ...(auth ? { Authorization: 'Bearer send-all-token' } : {}) }, body: body ? JSON.stringify({ clientId: 'send-all-test', clientName: 'Reviewer', ...body }) : undefined });
    const json = async (route: string, body?: any) => { const r = await api(route, body); assert.equal(r.status, 200, await r.clone().text()); return r.json() as Promise<any>; };
    db.prepare('UPDATE drawings SET custom_id=?,drawing_no=?,title=? WHERE id IN (?,?)').run('ID-01', '中文/主图', 'Title, "quoted"', 'dwg-001', 'dwg-002');
    await json('dwg-001/create', {}); await json('dwg-002/create', {});
    for (const [id, approval] of [['dwg-001', 'Approved'], ['dwg-002', 'Under review']]) {
      const live = await json(id + '/data');
      await json(id + '/ops', { baseRev: live.rev, batchId: randomUUID(), ops: [{ type: 'project.set', field: 'approval', baseRev: 0, value: approval }, ...(id === 'dwg-002' ? [{ type: 'comment.add', id: 'open-comment', roundIdNew: 'open-round' }] : [])] });
    }
    const repository = createProjectsApi(createApiClient({ baseUrl: origin + '/api', token: 'send-all-token' }));
    let project = await repository.loadProject({ id: p } as Project);
    const manual = { 'dwg-001': { engineer_a: { done: true }, __approved__: { done: true } }, 'dwg-002': { engineer_b: { done: true } } };
    assert.equal((await repository.saveReviewTracker(project.id, manual)).success, true);
    const tracker = await repository.loadReviewTracker(project.id);
    const cleared = Object.fromEntries(Object.entries(tracker).map(([id, entries]) => [id,
      Object.fromEntries(Object.keys(entries).map(key => [key, { done: false }]))]));
    // Send All clears via the project save (PATCH delta with the drawings and their tracker rows, as the
    // store sends it), not the single-check merge endpoint.
    project.drawings = project.drawings.map(d => d.id === 'dwg-001' || d.id === 'dwg-002' ? { ...d, status: tracker[d.id]?.__approved__?.done ? 'Approved' : 'Waiting Reply' } : d);
    const sent = project.drawings.filter(d => d.id === 'dwg-001' || d.id === 'dwg-002');
    assert.equal((await repository.saveDelta(project.id, { updatedDrawings: sent, reviewTracker: cleared })).success, true);
    const savedTracker = await repository.loadReviewTracker(project.id);
    assert.equal(Boolean(savedTracker['dwg-001'].__approved__.done), false);
    assert.equal(Boolean(savedTracker['dwg-001'].engineer_a.done), false);
    assert.equal(Boolean(savedTracker['dwg-002'].engineer_b.done), false);
    project = await repository.loadProject(project);
    assert.equal(project.drawings.find(d => d.id === 'dwg-001')!.status, 'Approved');
    assert.equal(project.drawings.find(d => d.id === 'dwg-002')!.status, 'Waiting Reply');
    // Exporting must use the latest server document after Send All status updates.
    const latest = await json('dwg-002/data');
    const changed = await json('dwg-002/ops', { baseRev: latest.rev, batchId: randomUUID(), ops: [{ type: 'project.set', field: 'revision', baseRev: 0, value: 'Latest' }] });
    const drawingIds = ['dwg-001','dwg-002','dwg-003'], batchId = randomUUID();
    assert.equal((await api('exports/batch', { drawingIds, batchId }, false)).status, 401);
    db.exec("INSERT INTO projects(id,name) VALUES('other-project','Other'); INSERT INTO drawings(id,project_id,drawing_no,title,status) VALUES('foreign-drawing','other-project','Other','Other','Reviewing')");
    assert.equal((await api('exports/batch', { drawingIds: ['dwg-001','foreign-drawing'], batchId: randomUUID() })).status, 400);
    assert.equal(db.prepare('SELECT COUNT(*) AS n FROM pcf_exports').get()!.n, 0);
    const response = await api('exports/batch', { drawingIds, batchId }); assert.equal(response.status, 200);
    assert.match(response.headers.get('Content-Disposition')!, /PG-VLEC-H2684_SendAll_\d{8}-\d{4}\.zip/);
    const entries = unzip(Buffer.from(await response.arrayBuffer())); assert.equal(entries.size, 3);
    const names = [...entries.keys()].filter(x => x.endsWith('.html'));
    assert.equal(names[0], 'ID-01-中文-主图-Title, -quoted--A-A.html'); assert.equal(names[1], 'ID-01-中文-主图-Title, -quoted--A-A_2.html');
    const bytes = entries.get('manifest.csv')!; assert.deepEqual([...bytes.subarray(0, 3)], [0xef, 0xbb, 0xbf]);
    assert.equal(bytes.toString('utf8').split('\r\n')[0].slice(1), 'drawingNo,title,round,approval,total,open,baseRev,exportId,file,status,reason');
    const manifest = csv(bytes.toString('utf8').slice(1));
    assert.equal(manifest[2].status, 'skipped'); assert.equal(manifest[2].reason, 'no PCF'); assert.equal(manifest[2].exportId, '');
    assert.equal(manifest[0].title, 'Title, "quoted"'); assert.equal(Number(manifest[1].baseRev), changed.rev);
    for (let i = 0; i < names.length; i++) {
      const html = entries.get(names[i])!.toString('utf8'), data = parseHTML(html);
      assert.equal(data.export.baseRev, Number(manifest[i].baseRev)); assert.equal(data.export.exportId, manifest[i].exportId);
      const preview = await json(drawingIds[i] + '/imports', { step: 'preview', html });
      assert.equal(preview.exportId, manifest[i].exportId); assert.equal(preview.ownerTampered, false);
    }
    assert.equal(db.prepare('SELECT COUNT(*) AS n FROM pcf_exports').get()!.n, 2);
    assert.equal((await api('exports/batch', { drawingIds: ['dwg-001'], batchId })).status, 409);
    await hub.close(); hub = await createHub();
    const retry = await fetch('http://127.0.0.1:' + hub.port + '/api/pcf/' + p + '/exports/batch', { method: 'POST', headers: { 'Content-Type': 'application/json', Authorization: 'Bearer send-all-token' }, body: JSON.stringify({ drawingIds, batchId }) });
    assert.equal(retry.status, 200);
    const retryRows = csv(unzip(Buffer.from(await retry.arrayBuffer())).get('manifest.csv')!.toString('utf8').slice(1));
    assert.deepEqual(retryRows.map(row => row.exportId), manifest.map(row => row.exportId));
    assert.equal(hub.db.prepare('SELECT COUNT(*) AS n FROM pcf_exports').get()!.n, 2);
    const baselines = await Promise.all(['dwg-001','dwg-002'].map(id => readdir(path.join(temp,'pcf',p,id,'exports'))));
    hub.db.exec("CREATE TRIGGER fail_second_export BEFORE INSERT ON pcf_exports WHEN NEW.drawing_id='dwg-002' BEGIN SELECT RAISE(ABORT,'test batch failure'); END");
    const failed = await fetch('http://127.0.0.1:' + hub.port + '/api/pcf/' + p + '/exports/batch', { method: 'POST', headers: { 'Content-Type': 'application/json', Authorization: 'Bearer send-all-token' }, body: JSON.stringify({ drawingIds, batchId: randomUUID() }) });
    assert.equal(failed.status, 500); assert.equal(hub.db.prepare('SELECT COUNT(*) AS n FROM pcf_exports').get()!.n, 2);
    assert.equal(hub.db.prepare('SELECT COUNT(*) AS n FROM pcf_export_batches').get()!.n, 1);
    assert.deepEqual(await Promise.all(['dwg-001','dwg-002'].map(id => readdir(path.join(temp,'pcf',p,id,'exports')))), baselines);
  } finally {
    if (hub) await hub.close(); for (const key of keys) { if (old[key] === undefined) delete process.env[key]; else process.env[key] = old[key]; }
    await rm(temp, { recursive: true, force: true });
  }
});

test('import-d1 and existing databases preserve legacy paths and APR without adding tracker columns', async () => {
  assert.equal(normalizeLegacySql("INSERT INTO projects(webdav_path) VALUES('webdav_path'); -- webdav_path"), "INSERT INTO projects(storage_path) VALUES('webdav_path'); -- webdav_path");
  const temp = await mkdtemp(path.join(tmpdir(), 'pahub-send-all-legacy-'));
  try {
    const schema = migrationSql('001_schema.sql').replaceAll('storage_path','webdav_path');
    const seed = (await readFile(path.join(ROOT_DIR,'hub-server/test/fixtures/seed-test-data.sql'),'utf8')).replaceAll('storage_path','webdav_path');
    const legacy = schema + '\n' + seed + "\nINSERT INTO review_tracker(project_id,drawing_id,raw_drawing_ref,reviewer_id,done) VALUES('proj-test-001','dwg-001','dwg-001','__approved__',0);";
    const existingFile = path.join(temp,'existing.db'), sqlite = new DatabaseSync(existingFile); sqlite.exec(legacy); sqlite.close();
    const upgraded = openDatabase(existingFile);
    try { assert.equal(upgraded.prepare('PRAGMA table_info(review_tracker)').all().some(row => row.name === 'source'), false); assert.equal(upgraded.prepare("SELECT done FROM review_tracker WHERE reviewer_id='__approved__'").get()!.done, 0); } finally { upgraded.close(); }
    const sqlFile = path.join(temp,'old-d1.sql'); await writeFile(sqlFile,legacy);
    assert.equal((await importData(sqlFile,path.join(temp,'imported.db'))).drawings,6);
    const imported = openDatabase(path.join(temp,'imported.db'));
    try { assert.equal(imported.prepare('PRAGMA table_info(review_tracker)').all().some(row => row.name === 'source'), false); assert.equal(imported.prepare("SELECT done FROM review_tracker WHERE reviewer_id='__approved__'").get()!.done,0); } finally { imported.close(); }
  } finally { await rm(temp, { recursive: true, force: true }); }
});

test('existing tracker source columns are ignored by reads, writes and verification', async () => {
  const temp = await mkdtemp(path.join(tmpdir(), 'pahub-tracker-extra-column-'));
  const keys = ['PORT', 'PAHUB_DATA_DIR', 'PAPC_DB_PATH', 'API_TOKEN'];
  const old = Object.fromEntries(keys.map(key => [key, process.env[key]]));
  Object.assign(process.env, { PORT: '0', PAHUB_DATA_DIR: temp, PAPC_DB_PATH: path.join(temp, 'papc.db'), API_TOKEN: '' });
  let hub: Awaited<ReturnType<typeof createHub>> | undefined;
  try {
    hub = await createHub();
    hub.db.exec(await readFile(path.join(ROOT_DIR, 'hub-server/test/fixtures/seed-test-data.sql'), 'utf8'));
    hub.db.exec("ALTER TABLE review_tracker ADD COLUMN source TEXT; UPDATE review_tracker SET source='ignored'; CREATE TRIGGER reject_source_update BEFORE UPDATE OF source ON review_tracker BEGIN SELECT RAISE(ABORT,'source must be ignored'); END;");
    await hub.close(); hub = await createHub();
    const repository = createProjectsApi(createApiClient({ baseUrl: 'http://127.0.0.1:' + hub.port + '/api' }));
    const project = await repository.loadProject({ id: 'proj-test-001' } as Project);
    let tracker = await repository.loadReviewTracker(project.id);
    assert.equal('source' in tracker['dwg-001'].engineer_a, false);
    tracker['dwg-001'].engineer_a = { done: false };
    assert.equal((await repository.saveReviewTracker(project.id, tracker)).success, true);
    assert.equal((await repository.saveDelta(project.id, { reviewTracker: tracker })).success, true);
    tracker = await repository.loadReviewTracker(project.id);
    assert.equal(Boolean(tracker['dwg-001'].engineer_a.done), false); assert.equal(tracker['dwg-001'].engineer_a.doneAt ?? null, null);
    assert.ok(hub.db.prepare('PRAGMA table_info(review_tracker)').all().some(row => row.name === 'source'));
  } finally {
    if (hub) await hub.close();
    for (const key of keys) { if (old[key] === undefined) delete process.env[key]; else process.env[key] = old[key]; }
    await rm(temp, { recursive: true, force: true });
  }
});

test('createZipAsync matches createZip output structure, CRC32 and UTF-8 entry order', async () => {
  const entries = [
    { name: '中文/图纸-1.html', data: '<html><body>' + 'A'.repeat(2048) + '</body></html>' },
    { name: 'drawing-2.html', data: Buffer.from('<html><body>' + 'B'.repeat(4096) + '</body></html>', 'utf8') },
    { name: 'manifest.csv', data: '\uFEFFcol1,col2\r\n1,2\r\n' },
  ];
  const fixedNow = new Date(2026, 11, 5, 15, 30, 0);
  const syncZip = createZip(entries, fixedNow);
  const asyncZip = await createZipAsync(entries, fixedNow, { concurrency: 2 });
  assert.deepEqual([...unzip(asyncZip).entries()], [...unzip(syncZip).entries()]);
  assert.equal(Buffer.compare(asyncZip, syncZip), 0);
});

test('Send All batch re-inlines externalized images, passes HMAC preview, and cleans up on rollback', async () => {
  const temp = await mkdtemp(path.join(tmpdir(), 'pahub-send-all-images-'));
  const keys = ['PORT', 'PAHUB_DATA_DIR', 'PAPC_DB_PATH', 'API_TOKEN', 'ADMIN_PASSWORD'];
  const old = Object.fromEntries(keys.map(k => [k, process.env[k]]));
  Object.assign(process.env, { PORT: '0', PAHUB_DATA_DIR: temp, PAPC_DB_PATH: path.join(temp, 'papc.db'), API_TOKEN: 'send-all-token', ADMIN_PASSWORD: '' });
  let hub: Awaited<ReturnType<typeof createHub>> | undefined;
  try {
    hub = await createHub();
    hub.db.exec(await readFile(path.join(ROOT_DIR, 'hub-server/test/fixtures/seed-test-data.sql'), 'utf8'));
    const p = 'proj-test-001', origin = 'http://127.0.0.1:' + hub.port;
    const call = async (route: string, body?: any) => {
      const r = await fetch(origin + '/api/pcf/' + p + '/' + route, {
        method: body ? 'POST' : 'GET',
        headers: { 'Content-Type': 'application/json', Authorization: 'Bearer send-all-token' },
        body: body ? JSON.stringify({ clientId: 'img-test', clientName: 'Reviewer', ...body }) : undefined,
      });
      assert.equal(r.status, 200, await r.clone().text());
      return r;
    };
    const png1x1 = 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=';
    await call('dwg-001/create', {});
    await call('dwg-002/create', {});
    for (const id of ['dwg-001', 'dwg-002']) {
      const live = await (await call(id + '/data')).json() as any;
      await call(id + '/ops', {
        baseRev: live.rev,
        batchId: randomUUID(),
        ops: [
          { type: 'comment.add', id: 'c-' + id, roundIdNew: 'r-' + id },
          {
            type: 'content.set',
            commentId: 'c-' + id,
            roundId: 'r-' + id,
            side: 'owner',
            baseRev: 0,
            value: { text: 'Check', html: '<p>Check</p>', fill: '', images: [{ id: 'im-1', name: 'snap.png', mime: 'image/png', data: png1x1, width: 1, height: 1 }] },
          },
        ],
      });
    }
    const batchId = randomUUID();
    const res = await call('exports/batch', { drawingIds: ['dwg-001', 'dwg-002'], batchId });
    const entries = unzip(Buffer.from(await res.arrayBuffer()));
    const htmlNames = [...entries.keys()].filter(name => name.endsWith('.html'));
    assert.equal(htmlNames.length, 2);
    for (let i = 0; i < htmlNames.length; i++) {
      const html = entries.get(htmlNames[i])!.toString('utf8');
      const data = parseHTML(html);
      assert.equal(data.comments[0].rounds[0].owner.images[0].data, png1x1);
      const preview = await (await call(['dwg-001', 'dwg-002'][i] + '/imports', { step: 'preview', html })).json() as any;
      assert.equal(preview.ownerTampered, false);
    }

    // Rollback must leave zero orphan baseline files even when async writes already ran.
    const beforeFiles = await Promise.all(['dwg-001', 'dwg-002'].map(id => readdir(path.join(temp, 'pcf', p, id, 'exports'))));
    hub.db.exec("CREATE TRIGGER abort_img_export BEFORE INSERT ON pcf_exports WHEN NEW.drawing_id='dwg-002' BEGIN SELECT RAISE(ABORT,'rollback check'); END");
    const failed = await fetch(origin + '/api/pcf/' + p + '/exports/batch', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: 'Bearer send-all-token' },
      body: JSON.stringify({ clientId: 'img-test', drawingIds: ['dwg-001', 'dwg-002'], batchId: randomUUID() }),
    });
    assert.equal(failed.status, 500);
    assert.deepEqual(await Promise.all(['dwg-001', 'dwg-002'].map(id => readdir(path.join(temp, 'pcf', p, id, 'exports')))), beforeFiles);
  } finally {
    if (hub) await hub.close();
    for (const key of keys) { if (old[key] === undefined) delete process.env[key]; else process.env[key] = old[key]; }
    await rm(temp, { recursive: true, force: true });
  }
});

test('PcfStorage.index caches verified files and detects external file updates', async () => {
  const temp = await mkdtemp(path.join(tmpdir(), 'pahub-index-cache-'));
  try {
    const db = openDatabase(path.join(temp, 'papc.db'));
    try {
      db.exec(await readFile(path.join(ROOT_DIR, 'hub-server/test/fixtures/seed-test-data.sql'), 'utf8'));
      const storage = new PcfStorage(db, temp);
      storage.create('proj-test-001', 'dwg-001', { clientId: 'test', clientName: 'Test', ip: '' });
      const first = storage.index('proj-test-001');
      assert.equal(first.length, 1);
      assert.equal(first[0].rev, 1);
      // Warm index call must reuse cache without parsing disk files again.
      const second = storage.index('proj-test-001');
      assert.equal(second.length, 1);
      assert.equal(second[0].rev, 1);

      // Externally bump revision on disk (with updated mtime/size) and ensure index repairs pcf_index.
      const pcfFile = storage.file('proj-test-001', 'dwg-001');
      const doc = JSON.parse(await readFile(pcfFile, 'utf8'));
      doc.hub.rev = 2;
      doc.project.revision = 'B';
      doc.hub.lastChange = { clientId: 'ext', clientName: 'External', ip: '', ops: [] };
      await writeFile(pcfFile, JSON.stringify(doc), 'utf8');
      const repaired = storage.index('proj-test-001');
      assert.equal(repaired[0].rev, 2);
    } finally {
      db.close();
    }
  } finally {
    await rm(temp, { recursive: true, force: true });
  }
});

test('M1: Retry Send replays a pending batch directly without calling saveProject first', async () => {
  const dirty = { ...makeDrawing('d1', 'rev-1'), title: 'Local unsaved title' };
  const project = makeProject('m1-retry', [dirty]);
  const batchId = randomUUID();
  const rows = [{ id: 'd1', rev: 'rev-1', currentRound: 'A', approved: false }];
  let saveCalls = 0, sendCalls = 0, exportCalls = 0;
  await withTrackerUi({
    project,
    tracker: { d1: { Engineer: { done: 1 } } } as any,
    storage: {
      'pahub.lastSendBatch.m1-retry': JSON.stringify({
        version: 2, projectId: 'm1-retry', drawingIds: ['d1'], batchId, rows, state: 'pending',
      }),
    },
    state: {
      _dirtyDrawingIds: new Set(['d1']),
      _dirtyDrawingFields: { d1: new Set(['title']) },
    },
    saveProject: async () => { saveCalls++; return false; },
    fetch: async (url, _init, body) => {
      if (url.endsWith('/m1-retry/send-all')) {
        sendCalls++;
        assert.equal(body.batchId, batchId);
        assert.deepEqual(body.rows, rows);
        return Response.json(makeReceipt(body.rows));
      }
      if (url.endsWith('/exports/batch')) {
        exportCalls++;
        return new Response(new Blob(['zip']));
      }
      assert.fail('Unexpected request: ' + url);
    },
  }, async ({ dom, useStore, act }) => {
    await act(async () => { findButton(dom, 'Retry Send')!.click(); });
    assert.equal(saveCalls, 0, 'Retry Send must never call saveProject before replaying a pending batch');
    assert.equal(sendCalls, 1);
    assert.equal(exportCalls, 1);
    const drawing = useStore.getState().data.projects[0].drawings[0];
    assert.equal(drawing.status, 'Waiting Reply');
    assert.equal(drawing.title, 'Local unsaved title');
  });
});

test('M4: Retry/Download Again respects permissions, clears on 404 but keeps on 403, discards through the server, and resets manual selection on commit', async () => {
  const batchId = randomUUID();
  const rows = [{ id: 'd1', rev: 'rev-1', currentRound: 'A', approved: false }];
  const pending = JSON.stringify({
    version: 2, projectId: 'm4-project', drawingIds: ['d1'], batchId, rows, state: 'pending',
  });
  // Legacy non-admin sees neither Retry Send nor Discard Batch.
  await withTrackerUi({
    project: makeProject('m4-project', [makeDrawing('d1', 'rev-1')]),
    tracker: { d1: { Engineer: { done: 1 } } } as any,
    isEditMode: false,
    storage: { 'pahub.lastSendBatch.m4-project': pending },
    fetch: async () => assert.fail('No requests allowed without edit permission'),
  }, async ({ dom }) => {
    assert.equal(findButton(dom, 'Retry Send'), undefined);
    assert.equal(findButton(dom, 'Discard Batch'), undefined);
  });
  // KJX reviewer (can('drawing.update') === false) sees neither button even on an ownerless legacy committed archive.
  await withTrackerUi({
    project: makeProject('m4-project', [makeDrawing('d1', 'rev-1')]),
    tracker: { d1: { Engineer: { done: 1 } } } as any,
    isEditMode: true,
    session: { mode: 'kjx', user: { id: 'rev-1', role: 'reviewer', name: 'Rev' } },
    state: { can: () => false },
    storage: { 'pahub.lastSendBatch.m4-project': JSON.stringify({ projectId: 'm4-project', drawingIds: ['d1'], batchId }) },
    fetch: async () => assert.fail('No requests allowed without send permission'),
  }, async ({ dom }) => {
    assert.equal(findButton(dom, 'Download Again'), undefined);
    assert.equal(findButton(dom, 'Retry Send'), undefined);
  });
  // 404 can only come from an uncommitted request: it clears a stuck pending batch so Send All is usable again.
  await withTrackerUi({
    project: makeProject('m4-project', [makeDrawing('d1', 'rev-1')]),
    tracker: { d1: { Engineer: { done: 1 } } } as any,
    storage: { 'pahub.lastSendBatch.m4-project': pending },
    fetch: async (url) => {
      if (url.endsWith('/m4-project/send-all')) return Response.json({ error: 'missing' }, { status: 404 });
      assert.fail('Unexpected request: ' + url);
    },
  }, async ({ dom, act }) => {
    assert.equal(findButton(dom, 'Send All')!.disabled, true);
    await act(async () => { findButton(dom, 'Retry Send')!.click(); });
    assert.equal(dom.window.localStorage.getItem('pahub.lastSendBatch.m4-project'), null);
    assert.equal(findButton(dom, 'Retry Send'), undefined);
    assert.equal(findButton(dom, 'Send All')!.disabled, false);
  });
  // 403 may arrive after the batch committed (revoked access, other account): the batch is kept.
  await withTrackerUi({
    project: makeProject('m4-project', [makeDrawing('d1', 'rev-1')]),
    tracker: { d1: { Engineer: { done: 1 } } } as any,
    storage: { 'pahub.lastSendBatch.m4-project': pending },
    fetch: async (url) => {
      if (url.endsWith('/m4-project/send-all')) return Response.json({ error: 'denied' }, { status: 403 });
      assert.fail('Unexpected request: ' + url);
    },
  }, async ({ dom, act }) => {
    await act(async () => { findButton(dom, 'Retry Send')!.click(); });
    assert.equal(dom.window.localStorage.getItem('pahub.lastSendBatch.m4-project'), pending);
    assert.ok(findButton(dom, 'Retry Send'));
    assert.equal(findButton(dom, 'Send All')!.disabled, true);
    assert.match(dom.window.document.body.innerHTML, /may already have been sent/);
  });
  // Discard asks the server; an uncommitted batch is closed and cleared without any other request.
  await withTrackerUi({
    project: makeProject('m4-project', [makeDrawing('d1', 'rev-1')]),
    tracker: { d1: { Engineer: { done: 1 } } } as any,
    storage: { 'pahub.lastSendBatch.m4-project': pending },
    fetch: async (url, init) => {
      if (url.endsWith('/m4-project/send-all/' + batchId + '/discard') && init?.method === 'POST') return Response.json({ discarded: true });
      assert.fail('Unexpected request: ' + url);
    },
  }, async ({ dom, act, confirmations }) => {
    assert.equal(findButton(dom, 'Send All')!.disabled, true);
    await act(async () => { findButton(dom, 'Discard Batch')!.click(); });
    assert.equal(confirmations.length, 0);
    assert.equal(dom.window.localStorage.getItem('pahub.lastSendBatch.m4-project'), null);
    assert.equal(findButton(dom, 'Discard Batch'), undefined);
    assert.equal(findButton(dom, 'Send All')!.disabled, false);
  });
  // A batch that had committed behind a lost response is finished and packed instead of being lost.
  let discardExports = 0;
  await withTrackerUi({
    project: makeProject('m4-project', [makeDrawing('d1', 'rev-1')]),
    tracker: { d1: { Engineer: { done: 1 } } } as any,
    storage: { 'pahub.lastSendBatch.m4-project': pending },
    fetch: async (url) => {
      if (url.endsWith('/discard')) return Response.json({ discarded: false, committed: makeReceipt(rows) });
      if (url.endsWith('/exports/batch')) { discardExports++; return new Response(new Blob(['zip'])); }
      assert.fail('Unexpected request: ' + url);
    },
  }, async ({ dom, useStore, act }) => {
    await act(async () => { findButton(dom, 'Discard Batch')!.click(); });
    assert.equal(discardExports, 1);
    assert.equal(JSON.parse(dom.window.localStorage.getItem('pahub.lastSendBatch.m4-project')!).state, 'committed');
    assert.ok(findButton(dom, 'Download Again'));
    assert.equal(findButton(dom, 'Discard Batch'), undefined);
    assert.equal(useStore.getState().data.projects[0].drawings[0].status, 'Waiting Reply');
    assert.match(dom.window.document.body.innerHTML, /already been sent/);
  });
  // When the server cannot answer, the batch is only dropped after an explicit confirmation.
  for (const force of [false, true]) {
    await withTrackerUi({
      project: makeProject('m4-project', [makeDrawing('d1', 'rev-1')]),
      tracker: { d1: { Engineer: { done: 1 } } } as any,
      storage: { 'pahub.lastSendBatch.m4-project': pending },
      confirm: () => force,
      fetch: async (url) => {
        if (url.endsWith('/discard')) return Response.json({ error: 'down' }, { status: 503 });
        assert.fail('Unexpected request: ' + url);
      },
    }, async ({ dom, act, confirmations }) => {
      await act(async () => { findButton(dom, 'Discard Batch')!.click(); });
      assert.equal(confirmations.length, 1);
      assert.match(confirmations[0], /could not confirm/);
      assert.equal(dom.window.localStorage.getItem('pahub.lastSendBatch.m4-project'), force ? null : pending);
      assert.equal(Boolean(findButton(dom, 'Discard Batch')), !force);
    });
  }
  // Partial send resets manualSelection to null so remaining/newly-ready drawings default to selected.
  await withTrackerUi({
    project: makeProject('m4-select', [makeDrawing('a', 'rev-a'), makeDrawing('b', 'rev-b')]),
    tracker: { a: { Engineer: { done: 1 } }, b: { Engineer: { done: 1 } } } as any,
    fetch: async (url, _init, body) => {
      if (url.endsWith('/index')) return Response.json([{ drawing_id: 'a' }, { drawing_id: 'b' }]);
      if (url.endsWith('/m4-select/send-all')) return Response.json(makeReceipt(body.rows));
      if (url.endsWith('/exports/batch')) return new Response(new Blob(['zip']));
      assert.fail('Unexpected request: ' + url);
    },
  }, async ({ dom, act }) => {
    const boxes = Array.from(dom.window.document.querySelectorAll('input[type="checkbox"]')) as HTMLInputElement[];
    assert.equal(boxes.length, 2);
    await act(async () => { boxes[0].click(); });
    assert.match(dom.window.document.body.textContent || '', /1 \/ 100 selected/);
    await act(async () => { findButton(dom, 'Send All')!.click(); });
    assert.match(dom.window.document.body.textContent || '', /1 \/ 100 selected/, 'remaining drawing b is still selected after reset to null');
  });
});

test('M2: refreshAfterStaleRound updates rev and assignees on clean drawings while preserving dirty conflict bases', async () => {
  const clean = makeDrawing('clean', 'rev-old-clean');
  const dirty = makeDrawing('dirty', 'rev-old-dirty');
  dirty.title = 'Local unsaved title';
  const project = makeProject('m2-project', [clean, dirty]);
  await withTrackerUi({
    project,
    tracker: { clean: { Engineer: { done: 0 } }, dirty: { Engineer: { done: 0 } } } as any,
    state: {
      _dirtyDrawingIds: new Set(['dirty']),
      _dirtyDrawingFields: { dirty: new Set(['title']) },
      _dirtyDrawingBase: { dirty: { rev: 'rev-old-dirty', values: { title: 'Original' } } },
      trackerWrites: {
        'k-clean': { projectId: 'm2-project', drawingId: 'clean', assignee: 'Engineer', done: true, round: 'A', phase: 'failed' },
        'k-dirty': { projectId: 'm2-project', drawingId: 'dirty', assignee: 'Engineer', done: true, round: 'A', phase: 'failed' },
      },
    },
    fetch: async (url, init) => {
      if (init?.method === 'PUT' && url.endsWith('/review-tracker')) {
        return Response.json({ error: 'stale round', code: 'TRACKER_ROUND_STALE', drawingIds: ['clean', 'dirty'] }, { status: 409 });
      }
      if (url.includes('/drawings?ids=clean')) {
        return Response.json({
          drawings: [{ ...makeDrawing('clean', 'rev-round-b-clean'), currentRound: 'B', assignees: ['Lead'], status: 'Reviewing' }],
          reviewTracker: { clean: { Lead: { done: 0 } } },
        });
      }
      if (url.includes('/drawings?ids=dirty')) {
        return Response.json({
          drawings: [{ ...makeDrawing('dirty', 'rev-round-b-dirty'), currentRound: 'B', assignees: ['Lead'], title: 'Server title', status: 'Reviewing' }],
          reviewTracker: { dirty: { Lead: { done: 0 } } },
        });
      }
      assert.fail('Unexpected request: ' + url);
    },
  }, async ({ useStore, act }) => {
    await act(async () => {
      assert.equal(await useStore.getState().retryTrackerWrite('k-clean'), false);
      assert.equal(await useStore.getState().retryTrackerWrite('k-dirty'), false);
      await tick();
      await tick();
    });
    const state = useStore.getState();
    const afterClean = state.data.projects[0].drawings.find((d: any) => d.id === 'clean');
    const afterDirty = state.data.projects[0].drawings.find((d: any) => d.id === 'dirty');
    assert.equal(afterClean.currentRound, 'B');
    assert.equal(afterClean.rev, 'rev-round-b-clean');
    assert.deepEqual(afterClean.assignees, ['Lead']);
    assert.equal(afterDirty.currentRound, 'B');
    assert.equal(afterDirty.rev, 'rev-old-dirty', 'dirty drawing keeps its local rev so conflict checks still fire');
    assert.deepEqual(afterDirty.assignees, ['Lead'], 'non-dirty assignees field refreshes cleanly');
    assert.equal(afterDirty.title, 'Local unsaved title');
    assert.equal(state._dirtyDrawingBase.dirty.rev, 'rev-old-dirty');
  });
});

test('Download Again packs a never-packed legacy batch above the limit in capped, deterministic chunks', async () => {
  const batchId = randomUUID();
  const ids = Array.from({ length: 101 }, (_, index) => 'l' + index);
  const legacy = JSON.stringify({ projectId: 'chunk-project', drawingIds: ids, batchId });
  const calls: Array<{ batchId: string; count: number }> = [];
  const run = () => withTrackerUi({
    project: makeProject('chunk-project', [makeDrawing('l0', 'rev-0')]),
    tracker: {} as any,
    storage: { 'pahub.lastSendBatch.chunk-project': legacy },
    fetch: async (url, _init, body) => {
      if (!url.endsWith('/exports/batch')) assert.fail('Unexpected request: ' + url);
      calls.push({ batchId: body.batchId, count: body.drawingIds.length });
      if (body.drawingIds.length > 100) return Response.json({ error: 'drawingIds must contain 1 to 100 drawings' }, { status: 400 });
      return new Response(new Blob(['zip']));
    },
  }, async ({ dom, act }) => {
    await act(async () => { findButton(dom, 'Download Again')!.click(); });
    for (let i = 0; i < 100 && !/downloaded as 2 ZIP files/.test(dom.window.document.body.innerHTML); i++) await act(async () => { await new Promise(r => setTimeout(r, 10)); });
    assert.match(dom.window.document.body.innerHTML, /downloaded as 2 ZIP files/);
  });
  await run();
  assert.deepEqual(calls.map(call => call.count), [101, 100, 1]);
  assert.equal(calls[0].batchId, batchId);
  assert.notEqual(calls[1].batchId, calls[2].batchId);
  for (const call of calls.slice(1)) assert.match(call.batchId, /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);
  const first = calls.slice(1).map(call => call.batchId);
  calls.length = 0;
  await run();
  assert.deepEqual(calls.slice(1).map(call => call.batchId), first, 'a repeated download replays the same chunk archives');
});
