/// <reference types="vite/client" />
import test from 'node:test';
import assert from 'node:assert/strict';
import { projectsApi } from '../../services/api/projectsApi';
import { ApiError } from '../../services/api/apiClient';
import type { Drawing, Project } from '../../types';
import { openDatabase } from '../src/database.ts';
import { PcfStorage } from '../src/pcf-storage.ts';
import { PcfRealtime } from '../src/pcf-realtime.ts';
import { ProjectWriter } from '../src/project-write.ts';
import { getProjectDetail } from '../src/project-read.ts';

const remark = { id: 'r1', content: 'seed remark', createdAt: '2026-11-01T00:00:00.000Z', resolved: false };
const initial = { id: 'd', customId: '001', drawingNo: 'D1', title: 'original', discipline: 'Hull', assignees: ['A'], status: 'Reviewing', currentRound: 'A', version: 'A', manualCommentsCount: 0, manualOpenCommentsCount: 0, logs: [], remarks: [remark], statusHistory: [], rev: 'rev-1' } as Drawing;

async function storeFixture() {
  const { useStore } = await import('../../store');
  useStore.setState({ session: null, pendingSaves: {}, saveStatuses: {} });
  useStore.setState({ activeProjectId: 'p', isEditMode: false, saveConflict: null, error: null, data: { ...useStore.getState().data, projects: [{ id: 'p', name: 'P', conf: { reviewers: [], disciplineDefaults: {}, roundACycle: 14, otherRoundsCycle: 7, holidays: [] }, drawings: [{ ...initial }] } as Project] }, _dirtyDrawingIds: new Set(), _dirtyDrawingFields: {}, _dirtyDrawingBase: {}, _deletedDrawingIds: new Set(), _dirtyConf: false, _dirtyTracker: false, _dirtyTrackerDrawingIds: new Set(), isLoading: false, refreshProjectPreservingDirty: async () => 0 } as any);
  return useStore;
}

test('save sends only edited fields with baseRev, their pre-edit values and id-based remark ops', async () => {
  const store = await storeFixture(); const original = projectsApi.saveDelta;
  let payload: any;
  projectsApi.saveDelta = async (_id, input) => { payload = input; return { success: true, verification: { ok: true, checked: 1, mismatched: [] }, drawings: [{ ...initial, title: 'mine', remarks: [{ ...remark, resolved: true }, { id: 'r2', content: 'new', createdAt: 'x', resolved: false }], rev: 'rev-2' }] } as any; };
  try {
    store.getState().updateDrawing('d', { title: 'first' });
    store.getState().updateDrawing('d', { title: 'mine' });
    store.getState().updateDrawing('d', { remarks: [{ ...remark, resolved: true }, { id: 'r2', content: 'new', createdAt: 'x', resolved: false }] });
    assert.equal(await store.getState().saveProject('p'), true);
    const sent = payload.updatedDrawings[0];
    assert.deepEqual(Object.keys(sent.changes), ['title'], 'no other fields, remarks travel as ops');
    assert.equal(sent.changes.title, 'mine');
    assert.equal(sent.baseRev, 'rev-1');
    assert.deepEqual(sent.base, { title: 'original' }, 'base is the value before the first edit');
    assert.deepEqual(sent.remarkOps.add.map((r: any) => r.id), ['r2']);
    assert.deepEqual(sent.remarkOps.update, [{ id: 'r1', content: 'seed remark', resolved: true, base: { content: 'seed remark', resolved: false } }]);
    assert.equal(sent.remarkOps.remove, undefined);
    const state = store.getState();
    assert.equal(state._dirtyDrawingIds.size, 0);
    assert.deepEqual(state._dirtyDrawingBase, {});
    assert.equal(state.data.projects[0].drawings[0].rev, 'rev-2', 'next save starts from the acknowledged revision');
  } finally { projectsApi.saveDelta = original; }
});

test('409 conflict: conflicting field takes the server value, other edits stay dirty, a clear notice is shown', async () => {
  const store = await storeFixture(); const original = projectsApi.saveDelta;
  let refreshed = 0;
  store.setState({ refreshProjectPreservingDirty: async () => { refreshed++; return 0; } } as any);
  const current = { ...initial, title: 'B title', remarks: [remark, { id: 'rb', content: 'B remark', createdAt: 'y', resolved: false }], rev: 'rev-b' };
  projectsApi.saveDelta = async () => { throw new ApiError('Drawing changed on the server since it was loaded', 409, { code: 'DRAWING_CONFLICT', conflicts: [{ id: 'd', customId: '001', fields: ['title'], current }] }); };
  try {
    store.getState().updateDrawing('d', { title: 'A title', discipline: 'A discipline' });
    assert.equal(await store.getState().saveProject('p'), false);
    const state = store.getState();
    const d = state.data.projects[0].drawings[0];
    assert.equal(d.title, 'B title', 'no silent overwrite: server title shown');
    assert.equal(d.discipline, 'A discipline', 'non-conflicting local edit kept');
    assert.deepEqual([...state._dirtyDrawingFields.d], ['discipline']);
    assert.ok(state._dirtyDrawingIds.has('d'));
    assert.deepEqual(state._dirtyDrawingBase.d.values, { discipline: 'Hull' });
    assert.ok(state.saveConflict);
    assert.match(state.saveConflict!.message, /Save conflict: 001 \(Title\)/);
    assert.deepEqual(state.saveConflict!.drawingIds, ['d']);
    assert.equal(state.isLoading, false);
    assert.equal(refreshed, 1, 'latest data reloaded after the conflict');
    state.clearSaveConflict();
    assert.equal(store.getState().saveConflict, null);
  } finally { projectsApi.saveDelta = original; }
});

test('409 conflict where every edited field conflicts adopts the whole server row and clears the drawing', async () => {
  const store = await storeFixture(); const original = projectsApi.saveDelta;
  const current = { ...initial, title: 'B title', discipline: 'B discipline', rev: 'rev-b' };
  projectsApi.saveDelta = async () => { throw new ApiError('conflict', 409, { code: 'DRAWING_CONFLICT', conflicts: [{ id: 'd', customId: '001', fields: ['title'], current }] }); };
  try {
    store.getState().updateDrawing('d', { title: 'A title' });
    assert.equal(await store.getState().saveProject('p'), false);
    const state = store.getState();
    assert.equal(state._dirtyDrawingIds.has('d'), false);
    assert.equal(state.data.projects[0].drawings[0].discipline, 'B discipline');
    assert.equal(state.data.projects[0].drawings[0].rev, 'rev-b');
  } finally { projectsApi.saveDelta = original; }
});

test('Keep mine replays only local remark operations against the latest SQLite row', async t => {
  const store = await storeFixture();
  const db = openDatabase(':memory:');
  const realtime = new PcfRealtime();
  const writer = new ProjectWriter(new PcfStorage(db, ''), realtime);
  t.after(() => { realtime.close(); db.close(); });
  const project = () => getProjectDetail(db, 'p') as unknown as Project;
  await writer.patch('p', { updatedDrawings: [{ id: 'd', changes: { remarks: [remark, { ...remark, id: 'r2' }] } }] });
  store.setState({ data: { ...store.getState().data, projects: [project()] },
    refreshProjectPreservingDirty: store.getInitialState().refreshProjectPreservingDirty });
  t.mock.method(projectsApi, 'loadProjectIfChanged', async () => project());
  t.mock.method(projectsApi, 'loadReviewTrackerIfChanged', async () => null);
  t.mock.method(projectsApi, 'saveDelta', async (id: string, payload: object) => {
    try { return await writer.patch(id, payload); }
    catch (e: any) { throw new ApiError(e.message, e.status, e.body); }
  });
  store.getState().deleteRemark('d', 'r1');
  store.getState().toggleRemarkStatus('d', 'r2');
  store.getState().addRemark('d', 'local addition');
  await writer.patch('p', { updatedDrawings: [{ id: 'd', remarkOps: {
    update: [{ id: 'r1', resolved: true }, { id: 'r2', content: 'remote edit' }],
    add: [{ ...remark, id: 'r3', content: 'remote addition' }],
  } }] });
  assert.equal(await store.getState().saveProject('p'), false);
  assert.ok(store.getState().saveConflict?.mine?.[0].remarkOps);
  await writer.patch('p', { updatedDrawings: [{ id: 'd', remarkOps: { add: [{ ...remark, id: 'r4', content: 'after conflict' }] } }] });
  assert.equal(await store.getState().keepMyConflictValues(), true);
  const saved = project().drawings[0].remarks;
  assert.equal(saved.length, 4);
  assert.equal(saved.some(r => r.id === 'r1'), false);
  assert.equal(saved.find(r => r.id === 'r2')?.content, 'remote edit');
  assert.ok(saved.find(r => r.id === 'r2')?.resolved);
  assert.equal(saved.find(r => r.id === 'r3')?.content, 'remote addition');
  assert.equal(saved.find(r => r.id === 'r4')?.content, 'after conflict');
  assert.ok(saved.some(r => r.content === 'local addition'));
  assert.equal(store.getState().hasUnsavedChanges(), false);
});

test('KJX autosave accepts fresh edits after duplicate ID rollback without a manual retry', async t => {
  const store = await storeFixture();
  store.setState({ session: { mode: 'kjx', admin: true, requiresPassword: false, permissions: ['drawing.update'] }, isEditMode: true });
  let calls = 0;
  t.mock.method(projectsApi, 'saveDelta', async () => {
    if (++calls === 1) throw new ApiError('Duplicate', 409, { code: 'DUPLICATE_CUSTOM_ID', duplicates: [{ id: 'd', customId: 'taken' }] });
    return { success: true };
  });
  store.getState().updateDrawing('d', { customId: 'taken' });
  assert.equal(await store.getState().saveProject('p'), false);
  assert.equal(store.getState().data.projects[0].drawings[0].customId, initial.customId);
  assert.equal(store.getState().hasUnsavedChanges(), false);
  assert.match(store.getState().saveConflict!.message, /Duplicate drawing ID/);
  assert.equal(store.getState().saveStatuses.p.retryAt, undefined);
  store.getState().updateDrawing('d', { title: 'next edit' });
  assert.equal(await store.getState().saveProject('p'), true);
  assert.equal(calls, 2);
  assert.equal(store.getState().hasUnsavedChanges(), false);
});

test('ApiError keeps the parsed JSON body of a 409 response', async () => {
  const { createApiClient } = await import('../../services/api/apiClient');
  const client = createApiClient({ origin: 'http://x', fetch: (async () => new Response(JSON.stringify({ code: 'DRAWING_CONFLICT', conflicts: [{ id: 'd' }], error: 'changed' }), { status: 409 })) as any });
  await assert.rejects(client.request('projects/p', { method: 'PATCH' }), (e: any) => e instanceof ApiError && e.status === 409 && e.message === 'changed' && e.data.conflicts[0].id === 'd');
});

test('Keep mine restores a remark edited locally after remote deletion', async t => {
  const store = await storeFixture();
  const db = openDatabase(':memory:');
  const realtime = new PcfRealtime();
  const writer = new ProjectWriter(new PcfStorage(db, ''), realtime);
  t.after(() => { realtime.close(); db.close(); });
  const project = () => getProjectDetail(db, 'p') as unknown as Project;
  await writer.patch('p', { updatedDrawings: [{ id: 'd', changes: { remarks: [remark] } }] });
  store.setState({
    data: { ...store.getState().data, projects: [project()] },
    refreshProjectPreservingDirty: store.getInitialState().refreshProjectPreservingDirty,
  });
  t.mock.method(projectsApi, 'loadProjectIfChanged', async () => project());
  t.mock.method(projectsApi, 'loadReviewTrackerIfChanged', async () => null);
  t.mock.method(projectsApi, 'saveDelta', async (id: string, payload: object) => {
    try { return await writer.patch(id, payload); }
    catch (e: any) { throw new ApiError(e.message, e.status, e.body); }
  });
  store.getState().updateDrawing('d', { remarks: [{ ...remark, content: 'local edited remark', resolved: true }] });
  await writer.patch('p', { updatedDrawings: [{ id: 'd', remarkOps: { remove: [{ id: 'r1' }] } }] });
  assert.equal(await store.getState().saveProject('p'), false);
  assert.ok(store.getState().saveConflict?.mine?.[0].remarkOps);
  assert.equal(await store.getState().keepMyConflictValues(), true);
  const saved = project().drawings[0].remarks;
  assert.equal(saved.length, 1);
  assert.equal(saved[0].id, 'r1');
  assert.equal(saved[0].content, 'local edited remark');
  assert.equal(saved[0].createdAt, remark.createdAt);
  assert.equal(Boolean(saved[0].resolved), true);
  assert.equal(store.getState().hasUnsavedChanges(), false);
});

test('Keep mine returns false and retains saveConflict if refresh fails', async t => {
  const store = await storeFixture();
  store.setState({
    refreshProjectPreservingDirty: async () => { throw new Error('network error'); },
  } as any);
  const current = { ...initial, title: 'B title', rev: 'rev-b' };
  t.mock.method(projectsApi, 'saveDelta', async () => {
    throw new ApiError('conflict', 409, { code: 'DRAWING_CONFLICT', conflicts: [{ id: 'd', customId: '001', fields: ['title'], current }] });
  });
  store.getState().updateDrawing('d', { title: 'A title' });
  assert.equal(await store.getState().saveProject('p'), false);
  const conflictBefore = store.getState().saveConflict;
  assert.ok(conflictBefore?.mine?.length);
  assert.equal(await store.getState().keepMyConflictValues(), false);
  assert.equal(store.getState().saveConflict, conflictBefore);
});

test('toggleRemarkStatus records field-level dirty state and baseline and sends remarkOps', async t => {
  const store = await storeFixture();
  let payload: any;
  t.mock.method(projectsApi, 'saveDelta', async (_id: string, input: any) => {
    payload = input;
    return { success: true, verification: { ok: true, checked: 1, mismatched: [] }, drawings: [{ ...initial, remarks: [{ ...remark, resolved: true }], rev: 'rev-2' }] } as any;
  });
  store.getState().toggleRemarkStatus('d', 'r1');
  const state = store.getState();
  assert.ok(state._dirtyDrawingIds.has('d'));
  assert.deepEqual([...state._dirtyDrawingFields.d], ['remarks']);
  assert.deepEqual(state._dirtyDrawingBase.d, { rev: 'rev-1', values: { remarks: [remark] } });
  assert.equal(await store.getState().saveProject('p'), true);
  const sent = payload.updatedDrawings[0];
  assert.deepEqual(sent.changes, {});
  assert.equal(sent.baseRev, 'rev-1');
  assert.deepEqual(sent.remarkOps, {
    update: [{ id: 'r1', content: 'seed remark', resolved: true, base: { content: 'seed remark', resolved: false } }],
  });
});

test('late 409 after switching activeProjectId does not corrupt new project dirty state or leave previous project stuck in conflict', async t => {
  const store = await storeFixture();
  const d1 = { ...initial, id: 'd1', customId: '001', title: 'p1 orig', rev: 'rev-1' } as Drawing;
  const d2 = { ...initial, id: 'd2', customId: '002', title: 'p2 orig', rev: 'rev-2' } as Drawing;
  const conf = { reviewers: [], disciplineDefaults: {}, roundACycle: 14, otherRoundsCycle: 7, holidays: [] };
  store.setState({
    activeProjectId: 'p1',
    data: {
      ...store.getState().data,
      projects: [
        { id: 'p1', name: 'P1', conf: { ...conf }, drawings: [d1] } as Project,
        { id: 'p2', name: 'P2', conf: { ...conf }, drawings: [d2] } as Project,
      ],
    },
  });
  let releaseSave!: () => void;
  const saveBlocked = new Promise<void>(resolve => { releaseSave = resolve; });
  t.mock.method(projectsApi, 'saveDelta', async () => {
    await saveBlocked;
    throw new ApiError('conflict', 409, {
      code: 'DRAWING_CONFLICT',
      conflicts: [{ id: 'd1', customId: '001', fields: ['title'], current: { ...d1, title: 'p1 server', rev: 'rev-1b' } }],
      confConflicts: [{ key: 'roundACycle', current: 10 }],
    });
  });

  store.getState().updateDrawing('d1', { title: 'p1 mine' });
  store.getState().updateProjectConfig('p1', { roundACycle: 20 });
  const pendingSave = store.getState().saveProject('p1');

  store.setState({
    activeProjectId: 'p2',
    _dirtyDrawingIds: new Set(),
    _dirtyDrawingFields: {},
    _dirtyDrawingBase: {},
    _dirtyConf: false,
    _dirtyConfKeys: new Set(),
    _dirtyConfBase: {},
    saveConflict: null,
    error: null,
  });
  store.getState().updateDrawing('d2', { title: 'p2 mine' });
  store.getState().updateProjectConfig('p2', { roundACycle: 30 });
  const p2Before = store.getState();
  const p2DirtyIds = [...p2Before._dirtyDrawingIds];
  const p2DirtyFields = [...p2Before._dirtyDrawingFields.d2];
  const p2DirtyBase = p2Before._dirtyDrawingBase.d2;

  releaseSave();
  assert.equal(await pendingSave, false);

  const state = store.getState();
  assert.deepEqual([...state._dirtyDrawingIds], p2DirtyIds);
  assert.deepEqual([...state._dirtyDrawingFields.d2], p2DirtyFields);
  assert.deepEqual(state._dirtyDrawingBase.d2, p2DirtyBase);
  assert.equal(state._dirtyConf, true);
  assert.deepEqual([...state._dirtyConfKeys], ['roundACycle']);
  assert.deepEqual(state._dirtyConfBase, { roundACycle: 14 });
  assert.equal(state.saveConflict, null);
  assert.equal(state.error, null);
  const p1 = state.data.projects.find(p => p.id === 'p1')!;
  assert.equal(p1.drawings[0].title, 'p1 server');
  assert.equal(p1.conf.roundACycle, 10);
  assert.equal(state.saveStatuses.p1.phase, 'saved');
  assert.equal(state.saveStatuses.p1.failure, undefined);
});
