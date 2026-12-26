/// <reference types="vite/client" />
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { createHub } from '../src/app.ts';
import { ROOT_DIR } from '../src/config.ts';
import { projectsApi } from '../../services/api/projectsApi';
import { useStore } from '../../store';
import { persistenceOptions } from '../../store/persistence';
import { applyConfigConflicts, replayMergedMapAfterAck } from '../../lib/project-config';
import type { Drawing, Project, ProjectConfig, SaveResult } from '../../types';

const PROJECT = 'proj-test-001';

async function hubFixture() {
  const dir = await mkdtemp(path.join(tmpdir(), 'pahub-save-rebase-'));
  const keys = ['PORT', 'PAHUB_DATA_DIR', 'PAPC_DB_PATH', 'API_TOKEN', 'PAHUB_BASIC_AUTH'];
  const old = Object.fromEntries(keys.map(k => [k, process.env[k]]));
  Object.assign(process.env, { PORT: '0', PAHUB_DATA_DIR: dir, PAPC_DB_PATH: path.join(dir, 'papc.db'), API_TOKEN: '', PAHUB_BASIC_AUTH: '' });
  const hub = await createHub({ host: '127.0.0.1', middleware: (_req, _res, next) => next() });
  hub.db.exec(await readFile(path.join(ROOT_DIR, 'hub-server/test/fixtures/seed-test-data.sql'), 'utf8'));
  const previousLocation = (globalThis as any).location;
  (globalThis as any).location = { origin: 'http://127.0.0.1:' + hub.port };
  const read = () => projectsApi.loadProject({ id: PROJECT } as Project);
  const cleanup = async () => {
    await hub.close();
    (globalThis as any).location = previousLocation;
    for (const [k, v] of Object.entries(old)) v === undefined ? delete process.env[k] : process.env[k] = v;
    await rm(dir, { recursive: true, force: true });
  };
  return { hub, read, cleanup };
}

function openProject(project: Project, extra: Record<string, unknown> = {}) {
  const current = useStore.getState();
  useStore.setState({
    activeProjectId: project.id, isEditMode: true, session: null, pendingSaves: {}, saveStatuses: {}, saveConflict: null,
    error: null, projectNotice: null, reviewTracker: {}, trackerWrites: {}, isLoading: false,
    data: { ...current.data, projects: [structuredClone(project)] },
    _dirtyDrawingIds: new Set<string>(), _dirtyDrawingFields: {}, _dirtyDrawingBase: {},
    _deletedDrawingIds: new Set<string>(), _deletedDrawingRevisions: {},
    _dirtyConf: false, _dirtyConfKeys: new Set<keyof ProjectConfig>(), _dirtyConfBase: {},
    _dirtyTracker: false, _dirtyTrackerDrawingIds: new Set<string>(),
    ...extra,
  } as any);
}

const newDrawing = (id: string, customId: string, drawingNo: string, title: string) => ({
  id, customId, drawingNo, title, version: '0', status: 'Pending', assignees: [], discipline: 'Structure',
} as unknown as Drawing);

test('R5 409: retrying after accepting the conflicted discipline keeps a colleague\'s edit to another discipline', async () => {
  const f = await hubFixture();
  try {
    const initial = await f.read();
    const original = initial.conf.disciplineDefaults;
    openProject(initial);
    const state = () => useStore.getState();
    const change = (patch: Record<string, string>) => state().updateProjectConfig(PROJECT, { disciplineDefaults: { ...state().data.projects[0].conf.disciplineDefaults, ...patch } });
    change({ Structure: 'engineer_b', Electrical: 'engineer_a' });
    const other = await projectsApi.saveDelta(PROJECT, { conf: { disciplineDefaults: { ...original, Structure: 'senior_eng_c', Piping: 'senior_eng_c' } }, confBase: { disciplineDefaults: original } });
    assert.equal((other as any).conf.disciplineDefaults.Piping, 'senior_eng_c');
    assert.equal(await state().saveProject(PROJECT, { manual: true }), false);
    assert.ok(state().saveConflict);
    assert.match(state().saveConflict!.message, /Structure/);
    assert.deepEqual(state().data.projects[0].conf.disciplineDefaults, { Electrical: 'engineer_a', Piping: 'senior_eng_c', Structure: 'senior_eng_c' });
    assert.deepEqual(state()._dirtyConfBase.disciplineDefaults, { Electrical: 'senior_eng_c', Piping: 'senior_eng_c', Structure: 'senior_eng_c' });
    assert.ok(state()._dirtyConfKeys.has('disciplineDefaults'));
    await state().refreshProjectPreservingDirty(PROJECT);
    assert.equal(await state().saveProject(PROJECT, { manual: true }), true);
    assert.deepEqual((await f.read()).conf.disciplineDefaults, { Electrical: 'engineer_a', Piping: 'senior_eng_c', Structure: 'senior_eng_c' });
    assert.equal(state()._dirtyConf, false);
    assert.equal(state()._dirtyConfKeys.size, 0);
    assert.deepEqual(state()._dirtyConfBase, {});
  } finally { await f.cleanup(); }
});

test('R5 receipt: an edit made while the save is in flight is replayed on the merged server map without dropping another discipline', async () => {
  const f = await hubFixture();
  const originalSave = projectsApi.saveDelta;
  try {
    const initial = await f.read();
    const original = initial.conf.disciplineDefaults;
    openProject(initial);
    const state = () => useStore.getState();
    const change = (patch: Record<string, string>) => state().updateProjectConfig(PROJECT, { disciplineDefaults: { ...state().data.projects[0].conf.disciplineDefaults, ...patch } });
    change({ Structure: 'engineer_b' });
    const other = await originalSave(PROJECT, { conf: { disciplineDefaults: { ...original, Piping: 'senior_eng_c' } }, confBase: { disciplineDefaults: original } });
    assert.equal((other as any).conf.disciplineDefaults.Piping, 'senior_eng_c');
    projectsApi.saveDelta = (async (pid: string, payload: any, ...args: any[]) => {
      const ack = await originalSave(pid, payload, ...args);
      change({ Electrical: 'engineer_a' });
      return ack;
    }) as typeof projectsApi.saveDelta;
    assert.equal(await state().saveProject(PROJECT, { manual: true }), true);
    projectsApi.saveDelta = originalSave;
    assert.deepEqual(state().data.projects[0].conf.disciplineDefaults, { Electrical: 'engineer_a', Piping: 'senior_eng_c', Structure: 'engineer_b' });
    assert.ok(state()._dirtyConfKeys.has('disciplineDefaults'));
    assert.equal((state()._dirtyConfBase.disciplineDefaults as Record<string, string>).Piping, 'senior_eng_c');
    assert.equal((state()._dirtyConfBase.disciplineDefaults as Record<string, string>).Structure, 'engineer_b');
    assert.equal(await state().saveProject(PROJECT, { manual: true }), true);
    assert.deepEqual((await f.read()).conf.disciplineDefaults, { Electrical: 'engineer_a', Piping: 'senior_eng_c', Structure: 'engineer_b' });
    assert.equal(state()._dirtyConf, false);
  } finally { projectsApi.saveDelta = originalSave; await f.cleanup(); }
});

test('R5 map conflict rebase adopts remote additions and deletions and replays only genuinely edited disciplines', () => {
  const base = { Structure: 'engineer_a', Piping: 'engineer_b', Electrical: 'senior_eng_c' };
  const server = { Structure: 'senior_eng_c', Piping: 'engineer_b', Hull: 'senior_eng_c' };
  const local = { Structure: 'engineer_b', Piping: 'engineer_c', Electrical: 'senior_eng_c', Outfitting: 'engineer_a' };
  const rebased = applyConfigConflicts(
    { disciplineDefaults: local } as unknown as ProjectConfig,
    [{ key: 'disciplineDefaults', entry: 'Structure', current: server }],
    new Set<keyof ProjectConfig>(['disciplineDefaults']),
    { disciplineDefaults: base },
  );
  assert.deepEqual(rebased.conf.disciplineDefaults, { Structure: 'senior_eng_c', Piping: 'engineer_c', Hull: 'senior_eng_c', Outfitting: 'engineer_a' }, 'conflict and remote entries take the server map; edited Piping and added Outfitting are replayed');
  assert.deepEqual(rebased.base.disciplineDefaults, server, 'baseline becomes the latest server map');
  assert.ok(rebased.keys.has('disciplineDefaults'));
  assert.equal((rebased.conf.disciplineDefaults as Record<string, unknown>).Electrical, undefined, 'remote deletion of a discipline this client did not edit is adopted');

  const clean = applyConfigConflicts(
    { disciplineDefaults: { Structure: 'engineer_b', Piping: 'engineer_b', Electrical: 'senior_eng_c' } } as unknown as ProjectConfig,
    [{ key: 'disciplineDefaults', entry: 'Structure', current: server }],
    new Set<keyof ProjectConfig>(['disciplineDefaults']),
    { disciplineDefaults: base },
  );
  assert.deepEqual(clean.conf.disciplineDefaults, server, 'stale untouched values never overwrite or resurrect remote entries');
  assert.equal(clean.keys.size, 0);
  assert.deepEqual(clean.base, {});
});

test('R5 map rebase: local clearing, remote deletions, remote additions and assignee array order/edits', () => {
  const base = { Piping: ['engineer_b', 'engineer_a'], Structure: ['engineer_a'], Electrical: ['senior_eng_c'], Hull: ['engineer_a', 'engineer_b'] };
  const server = { Piping: ['engineer_b', 'engineer_a'], Structure: ['senior_eng_c'], Hull: ['engineer_a', 'engineer_b'], Outfitting: ['senior_eng_c'] };
  const local = { Piping: [], Structure: ['engineer_a', 'engineer_b'], Electrical: ['senior_eng_c'], Hull: ['engineer_b', 'engineer_a'], Outfitting: ['engineer_a'] };
  const rebased = applyConfigConflicts(
    { defaultAssignees: local } as unknown as ProjectConfig,
    [{ key: 'defaultAssignees', entry: 'Structure', current: server }, { key: 'defaultAssignees', entry: 'Outfitting', current: server }],
    new Set<keyof ProjectConfig>(['defaultAssignees']),
    { defaultAssignees: base },
  );
  const result = rebased.conf.defaultAssignees as Record<string, string[]>;
  assert.deepEqual(result, { Structure: ['senior_eng_c'], Hull: ['engineer_a', 'engineer_b'], Outfitting: ['senior_eng_c'] }, 'cleared Piping stays deleted, reordered Hull adopts the server, conflicted Structure takes the server, new Outfitting conflicts with remote and is dropped');
  assert.equal('Piping' in result, false);
  assert.equal('Electrical' in result, false, 'remote deletion adopted');
  assert.deepEqual(rebased.base.defaultAssignees, server);
  assert.ok(rebased.keys.has('defaultAssignees'));

  const editBase = { Piping: ['engineer_b'], Structure: ['engineer_a'] };
  const editServer = { Piping: ['engineer_b'], Structure: ['senior_eng_c'], Hull: ['senior_eng_c'] };
  const editLocal = { Piping: ['engineer_b', 'engineer_a'], Structure: ['engineer_a', 'engineer_b'] };
  const replayed = applyConfigConflicts(
    { defaultAssignees: editLocal } as unknown as ProjectConfig,
    [{ key: 'defaultAssignees', entry: 'Structure', current: editServer }],
    new Set<keyof ProjectConfig>(['defaultAssignees']),
    { defaultAssignees: editBase },
  );
  assert.deepEqual(replayed.conf.defaultAssignees, { Piping: ['engineer_b', 'engineer_a'], Structure: ['senior_eng_c'], Hull: ['senior_eng_c'] }, 'a real non-conflicting assignee change is replayed; conflicted Structure and remote Hull take the server');
});

test('R5 receipt rebase replays only post-request edits, keeps order-insensitive equality and detects same-discipline concurrent adds', () => {
  const base = { Piping: ['engineer_b'], Structure: ['engineer_a'], Electrical: ['senior_eng_c'], Hull: ['engineer_a', 'engineer_b'] };
  const sent = { Piping: ['engineer_b'], Structure: ['engineer_a', 'engineer_b'], Electrical: ['senior_eng_c'], Hull: ['engineer_b', 'engineer_a'] };
  const server = { Piping: ['senior_eng_c'], Structure: ['engineer_a', 'engineer_b'], Hull: ['engineer_a', 'engineer_b'], Outfitting: ['senior_eng_c'] };
  const local = { Piping: ['engineer_b'], Structure: [], Electrical: ['senior_eng_c'], Hull: ['engineer_b', 'engineer_a'], Outfitting: ['engineer_a'] };
  const rebased = replayMergedMapAfterAck('defaultAssignees', server, sent, local);
  const value = rebased.value as Record<string, string[]>;
  assert.deepEqual(value, { Piping: ['senior_eng_c'], Hull: ['engineer_a', 'engineer_b'], Outfitting: ['engineer_a'] }, 'Piping takes the colleague value, Structure is cleared after the request, Electrical remote deletion is adopted, Hull order-only stays server, Outfitting post-request add is replayed');
  assert.equal('Electrical' in value, false);
  const baseMap = rebased.base as Record<string, string[]>;
  assert.deepEqual(baseMap, { Piping: ['senior_eng_c'], Structure: ['engineer_a', 'engineer_b'], Hull: ['engineer_a', 'engineer_b'] }, 'the replayed Structure baseline is what was sent; the concurrently added Outfitting has no sent baseline');
  assert.equal('Outfitting' in baseMap, false);
  assert.ok(rebased.dirty);

  const untouched = replayMergedMapAfterAck('defaultAssignees', server, sent, { ...sent });
  assert.deepEqual(untouched.value, server);
  assert.equal(untouched.dirty, false);

  const orderOnly = replayMergedMapAfterAck('defaultAssignees', server, { ...sent, Hull: ['engineer_a', 'engineer_b'] }, { ...sent, Hull: ['engineer_b', 'engineer_a'] });
  assert.deepEqual(orderOnly.value, server, 'assignee order alone is not replayed over the server map');
  assert.equal(orderOnly.dirty, false);
});

test('R5 store receipt rebase applies to defaultAssignees as well as disciplineDefaults', async () => {
  const conf = {
    reviewers: [], disciplineDefaults: {}, roundACycle: 14, otherRoundsCycle: 7, holidays: [],
    defaultAssignees: { Piping: ['engineer_b'], Structure: ['engineer_a'], Electrical: ['senior_eng_c'] },
  } as unknown as ProjectConfig;
  openProject({ id: 'p', name: 'P', conf, drawings: [] } as Project);
  const original = projectsApi.saveDelta;
  let payload: any;
  try {
    const state = () => useStore.getState();
    state().updateProjectConfig('p', { defaultAssignees: { ...state().data.projects[0].conf.defaultAssignees, Structure: ['engineer_a', 'engineer_b'] } });
    projectsApi.saveDelta = (async (_id: string, input: any) => {
      payload = JSON.parse(JSON.stringify(input));
      state().updateProjectConfig('p', { defaultAssignees: { ...state().data.projects[0].conf.defaultAssignees, Structure: [], Hull: ['engineer_b'] } });
      return {
        success: true, verification: { ok: true, checked: 0, mismatched: [] }, drawings: [],
        conf: { ...conf, defaultAssignees: { Piping: ['senior_eng_c'], Structure: ['engineer_a', 'engineer_b'], Hull: ['senior_eng_c'] } },
      } as unknown as SaveResult;
    }) as typeof projectsApi.saveDelta;
    assert.equal(await state().saveProject('p', { manual: true }), true);
    assert.deepEqual(payload.conf, { defaultAssignees: { Piping: ['engineer_b'], Structure: ['engineer_a', 'engineer_b'], Electrical: ['senior_eng_c'] } });
    assert.deepEqual(state().data.projects[0].conf.defaultAssignees, { Piping: ['senior_eng_c'], Hull: ['engineer_b'] });
    assert.deepEqual(state()._dirtyConfBase.defaultAssignees, { Piping: ['senior_eng_c'], Structure: ['engineer_a', 'engineer_b'] });
    assert.ok(state()._dirtyConfKeys.has('defaultAssignees'));
    let next: any;
    projectsApi.saveDelta = (async (_id: string, input: any) => {
      next = JSON.parse(JSON.stringify(input));
      return { success: true, verification: { ok: true, checked: 0, mismatched: [] }, drawings: [], conf: { ...conf, defaultAssignees: { Piping: ['senior_eng_c'], Hull: ['engineer_b'] } } } as unknown as SaveResult;
    }) as typeof projectsApi.saveDelta;
    assert.equal(await state().saveProject('p', { manual: true }), true);
    assert.deepEqual(next.conf, { defaultAssignees: { Piping: ['senior_eng_c'], Hull: ['engineer_b'] } });
    assert.deepEqual(next.confBase, { defaultAssignees: { Piping: ['senior_eng_c'], Structure: ['engineer_a', 'engineer_b'] } });
    assert.equal(state()._dirtyConf, false);
  } finally { projectsApi.saveDelta = original; }
});

test('R6 create acknowledgement: a field edited during the first save keeps the confirmed revision through reload and refresh, then conflicts with a colleague\'s edit', async () => {
  const f = await hubFixture();
  const originalSave = projectsApi.saveDelta;
  try {
    openProject(await f.read());
    const state = () => useStore.getState();
    const id = 'new-ship-01';
    state().bulkImportDrawings([newDrawing(id, 'NEW-1', 'N1', 'v1')]);
    projectsApi.saveDelta = (async (pid: string, payload: any, ...args: any[]) => {
      const ack = await originalSave(pid, payload, ...args);
      state().updateDrawing(id, { title: 'mine' });
      return ack;
    }) as typeof projectsApi.saveDelta;
    assert.equal(await state().saveProject(PROJECT, { manual: true }), true);
    projectsApi.saveDelta = originalSave;
    const first = (await f.read()).drawings.find(d => d.id === id)!;
    assert.equal(first.title, 'v1');
    assert.match(first.rev!, /^[0-9a-f]{16}$/);
    assert.deepEqual(state()._dirtyDrawingBase[id], { rev: first.rev, values: { title: 'v1' } });
    assert.deepEqual([...state()._dirtyDrawingFields[id]], ['title']);
    const localAfterAck = state().data.projects[0].drawings.find(d => d.id === id)!;
    assert.equal(localAfterAck.title, 'mine');
    assert.equal(localAfterAck.rev, first.rev);

    // Page reload: the confirmed revision and baseline survive persistence.
    const persisted = JSON.parse(JSON.stringify(persistenceOptions.partialize!(state())));
    const restored = persistenceOptions.merge!(persisted, state());
    useStore.setState(restored as any);
    assert.deepEqual(state()._dirtyDrawingBase[id], { rev: first.rev, values: { title: 'v1' } });
    assert.deepEqual([...state()._dirtyDrawingFields[id]], ['title']);

    const independent = await originalSave(PROJECT, { updatedDrawings: [{ id, baseRev: first.rev, base: { title: first.title }, changes: { title: 'theirs' } }] });
    assert.equal(independent.verification?.ok, true);
    assert.equal((await f.read()).drawings.find(d => d.id === id)!.title, 'theirs');

    // Refresh before submitting must keep the earlier confirmed baseline, not adopt their newer revision.
    await state().refreshProjectPreservingDirty(PROJECT);
    assert.equal(state().data.projects[0].drawings.find(d => d.id === id)!.title, 'mine');
    assert.deepEqual(state()._dirtyDrawingBase[id], { rev: first.rev, values: { title: 'v1' } });
    let sent: any;
    projectsApi.saveDelta = (async (pid: string, payload: any, ...args: any[]) => {
      sent = payload.updatedDrawings?.find((d: any) => d.id === id);
      return originalSave(pid, payload, ...args);
    }) as typeof projectsApi.saveDelta;
    assert.equal(await state().saveProject(PROJECT, { manual: true }), false);
    projectsApi.saveDelta = originalSave;
    assert.deepEqual(sent, { id, changes: { title: 'mine' }, baseRev: first.rev, base: { title: 'v1' } });
    assert.equal((await f.read()).drawings.find(d => d.id === id)!.title, 'theirs');
    const mine = state().saveConflict?.mine?.find(v => v.drawingId === id);
    assert.equal(mine?.mine, 'mine');
    assert.equal(mine?.theirs, 'theirs');
    assert.equal(state().hasUnsavedChanges(), false);
  } finally { projectsApi.saveDelta = originalSave; await f.cleanup(); }
});

test('R6 create acknowledgement: a different field edited during the first save merges with a colleague\'s later edit', async () => {
  const f = await hubFixture();
  const originalSave = projectsApi.saveDelta;
  try {
    openProject(await f.read());
    const state = () => useStore.getState();
    const id = 'new-ship-02';
    state().bulkImportDrawings([newDrawing(id, 'NEW-2', 'N2', 'v1')]);
    projectsApi.saveDelta = (async (pid: string, payload: any, ...args: any[]) => {
      const ack = await originalSave(pid, payload, ...args);
      state().updateDrawing(id, { discipline: 'Electrical' });
      return ack;
    }) as typeof projectsApi.saveDelta;
    assert.equal(await state().saveProject(PROJECT, { manual: true }), true);
    projectsApi.saveDelta = originalSave;
    const first = (await f.read()).drawings.find(d => d.id === id)!;
    assert.equal(first.discipline, 'Structure');
    assert.deepEqual(state()._dirtyDrawingBase[id], { rev: first.rev, values: { discipline: 'Structure' } });
    assert.deepEqual([...state()._dirtyDrawingFields[id]], ['discipline']);
    const independent = await originalSave(PROJECT, { updatedDrawings: [{ id, baseRev: first.rev, base: { title: first.title }, changes: { title: 'theirs' } }] });
    assert.equal(independent.verification?.ok, true);
    let sent: any;
    projectsApi.saveDelta = (async (pid: string, payload: any, ...args: any[]) => {
      sent = payload.updatedDrawings?.find((d: any) => d.id === id);
      return originalSave(pid, payload, ...args);
    }) as typeof projectsApi.saveDelta;
    assert.equal(await state().saveProject(PROJECT, { manual: true }), true);
    projectsApi.saveDelta = originalSave;
    assert.deepEqual(sent, { id, changes: { discipline: 'Electrical' }, baseRev: first.rev, base: { discipline: 'Structure' } });
    const final = (await f.read()).drawings.find(d => d.id === id)!;
    assert.equal(final.title, 'theirs');
    assert.equal(final.discipline, 'Electrical');
    assert.equal(state().saveConflict, null);
    assert.equal(state().hasUnsavedChanges(), false);
  } finally { projectsApi.saveDelta = originalSave; await f.cleanup(); }
});

test('R6 lost receipt: replay reads back the confirmed revision and saves the still-dirty field versioned', async () => {
  const f = await hubFixture();
  const originalSave = projectsApi.saveDelta;
  try {
    openProject(await f.read());
    const state = () => useStore.getState();
    const id = 'new-ship-03';
    state().bulkImportDrawings([newDrawing(id, 'NEW-3', 'N3', 'v1')]);
    projectsApi.saveDelta = (async (pid: string, payload: any, ...args: any[]) => {
      await originalSave(pid, payload, ...args);
      state().updateDrawing(id, { title: 'mine' });
      throw new Error('receipt lost');
    }) as typeof projectsApi.saveDelta;
    assert.equal(await state().saveProject(PROJECT, { manual: true }), false);
    projectsApi.saveDelta = originalSave;
    const created = (await f.read()).drawings.find(d => d.id === id)!;
    assert.equal(created.title, 'v1');
    assert.match(created.rev!, /^[0-9a-f]{16}$/);
    assert.equal(state().data.projects[0].drawings.find(d => d.id === id)!.rev, undefined, 'local copy never received the revision');
    assert.deepEqual(state()._dirtyDrawingBase[id], { rev: undefined, values: { title: 'v1' } });
    let sent: any;
    projectsApi.saveDelta = (async (pid: string, payload: any, ...args: any[]) => {
      sent = payload.updatedDrawings?.find((d: any) => d.id === id);
      return originalSave(pid, payload, ...args);
    }) as typeof projectsApi.saveDelta;
    assert.equal(await state().saveProject(PROJECT, { manual: true }), true);
    projectsApi.saveDelta = originalSave;
    assert.deepEqual(sent, { id, changes: { title: 'mine' }, baseRev: created.rev, base: { title: 'v1' } });
    const final = (await f.read()).drawings.find(d => d.id === id)!;
    assert.equal(final.title, 'mine');
    assert.notEqual(final.rev, created.rev);
    assert.equal(state().hasUnsavedChanges(), false);
  } finally { projectsApi.saveDelta = originalSave; await f.cleanup(); }
});

test('R6 lost receipt: a colleague\'s later edit to the same field is flagged for review instead of being overwritten', async () => {
  const f = await hubFixture();
  const originalSave = projectsApi.saveDelta;
  try {
    openProject(await f.read());
    const state = () => useStore.getState();
    const id = 'new-ship-04';
    state().bulkImportDrawings([newDrawing(id, 'NEW-4', 'N4', 'v1')]);
    projectsApi.saveDelta = (async (pid: string, payload: any, ...args: any[]) => {
      await originalSave(pid, payload, ...args);
      state().updateDrawing(id, { title: 'mine' });
      throw new Error('receipt lost');
    }) as typeof projectsApi.saveDelta;
    assert.equal(await state().saveProject(PROJECT, { manual: true }), false);
    projectsApi.saveDelta = originalSave;
    const created = (await f.read()).drawings.find(d => d.id === id)!;
    const independent = await originalSave(PROJECT, { updatedDrawings: [{ id, baseRev: created.rev, base: { title: created.title }, changes: { title: 'theirs' } }] });
    assert.equal(independent.verification?.ok, true);
    let writes = 0;
    projectsApi.saveDelta = (async (pid: string, payload: any, ...args: any[]) => { writes++; return originalSave(pid, payload, ...args); }) as typeof projectsApi.saveDelta;
    assert.equal(await state().saveProject(PROJECT, { manual: true }), false);
    assert.equal(writes, 0, 'no unversioned write bypasses the conflict check');
    assert.equal((await f.read()).drawings.find(d => d.id === id)!.title, 'theirs');
    const mine = state().saveConflict?.mine?.find(v => v.drawingId === id);
    assert.equal(mine?.field, 'title');
    assert.equal(mine?.mine, 'mine');
    assert.equal(mine?.theirs, 'theirs');
    assert.equal(state().hasUnsavedChanges(), false);
    assert.equal(await state().keepMyConflictValues(), true);
    assert.equal((await f.read()).drawings.find(d => d.id === id)!.title, 'mine');
    assert.equal(state().saveConflict, null);
  } finally { projectsApi.saveDelta = originalSave; await f.cleanup(); }
});

test('R6 recovery: a confirmed drawing whose dirty baseline has no revision is read back and reviewed before any unversioned write', async () => {
  const initial = { id: 'd', customId: '001', drawingNo: 'D1', title: 'original', discipline: 'Hull', assignees: ['A'], status: 'Pending', currentRound: 'A', version: 'A', manualCommentsCount: 0, manualOpenCommentsCount: 0, logs: [], remarks: [], statusHistory: [], rev: 'rev-1' } as Drawing;
  openProject({ id: 'p', name: 'P', conf: { reviewers: [], disciplineDefaults: {}, holidays: [], roundACycle: 14, otherRoundsCycle: 7 } as unknown as ProjectConfig, drawings: [{ ...initial, title: 'mine', rev: 'rev-2' }] } as Project, {
    _dirtyDrawingIds: new Set(['d']), _dirtyDrawingFields: { d: new Set(['title']) }, _dirtyDrawingBase: { d: { rev: undefined, values: { title: 'original' } } },
  });
  const originalLoad = projectsApi.loadDrawings, originalSave = projectsApi.saveDelta;
  let reads = 0, writes = 0;
  try {
    projectsApi.loadDrawings = (async () => { reads++; return { drawings: [{ ...initial, title: 'theirs', rev: 'rev-3' }], missing: [], reviewTracker: {} }; }) as typeof projectsApi.loadDrawings;
    projectsApi.saveDelta = (async () => { writes++; return { success: true } as SaveResult; }) as typeof projectsApi.saveDelta;
    assert.equal(await useStore.getState().saveProject('p', { manual: true }), false);
    assert.equal(reads, 1);
    assert.equal(writes, 0);
    const mine = useStore.getState().saveConflict?.mine?.find(v => v.drawingId === 'd');
    assert.equal(mine?.field, 'title');
    assert.equal(mine?.mine, 'mine');
    assert.equal(mine?.theirs, 'theirs');
    assert.equal(useStore.getState().data.projects[0].drawings[0].title, 'theirs');
    assert.equal(useStore.getState()._dirtyDrawingBase.d, undefined);
  } finally { projectsApi.loadDrawings = originalLoad; projectsApi.saveDelta = originalSave; }
});

test('H1: KJX pendingSaves with an unversioned drawing base replays without infinite loadDrawings recursion', async () => {
  const initial = { id: 'd-pending', customId: 'P1', drawingNo: 'DP1', title: 'v1', discipline: 'Hull', assignees: ['A'], status: 'Pending', currentRound: 'A', version: '0', manualCommentsCount: 0, manualOpenCommentsCount: 0, logs: [], remarks: [], statusHistory: [] } as Drawing;
  const pendingPayload = { projectName: 'P', saveRequestId: 'req-h1', updatedDrawings: [{ id: 'd-pending', changes: { title: 'v1' } }] };
  openProject({ id: 'p', name: 'P', conf: { reviewers: [], disciplineDefaults: {}, holidays: [], roundACycle: 14, otherRoundsCycle: 7 } as unknown as ProjectConfig, drawings: [{ ...initial, title: 'mine' }] } as Project, {
    session: { mode: 'kjx', admin: false, requiresPassword: false, user: { id: 'mgr', username: 'mgr', name: 'Mgr', title: null, disciplines: [], role: 'manager' }, permissions: ['drawing.update', 'project.settings'] },
    pendingSaves: {
      p: {
        actorId: 'mgr',
        payload: pendingPayload,
        project: { id: 'p', name: 'P', conf: { reviewers: [], disciplineDefaults: {}, holidays: [], roundACycle: 14, otherRoundsCycle: 7 }, drawings: [initial] },
        tracker: {},
        source: {
          _dirtyDrawingIds: ['d-pending'],
          _dirtyDrawingFields: { 'd-pending': ['title'] },
          _dirtyDrawingBase: { 'd-pending': { rev: undefined, values: { title: 'v1' } } },
          _deletedDrawingIds: [],
          _deletedDrawingRevisions: {},
          _dirtyConf: false,
          _dirtyConfKeys: [],
          _dirtyConfBase: {},
          _dirtyTracker: false,
          _dirtyTrackerDrawingIds: [],
        },
      },
    },
    _dirtyDrawingIds: new Set(['d-pending']),
    _dirtyDrawingFields: { 'd-pending': new Set(['title']) },
    _dirtyDrawingBase: { 'd-pending': { rev: undefined, values: { title: 'v1' } } },
  });
  const originalLoad = projectsApi.loadDrawings, originalSave = projectsApi.saveDelta;
  let reads = 0, writes = 0;
  try {
    projectsApi.loadDrawings = (async () => { reads++; return { drawings: [{ ...initial, rev: 'rev-1' }], missing: [], reviewTracker: {} }; }) as typeof projectsApi.loadDrawings;
    projectsApi.saveDelta = (async (_pid: string, payload: any) => {
      writes++;
      assert.equal(payload.saveRequestId, 'req-h1');
      return { success: true, verification: { ok: true, checked: 1, mismatched: [] }, drawings: [{ ...initial, rev: 'rev-1' }] } as SaveResult;
    }) as typeof projectsApi.saveDelta;
    assert.equal(await useStore.getState().saveProject('p', { manual: true }), true);
    assert.equal(reads, 0, 'pending save replay must not recurse into unversioned read-back recovery');
    assert.equal(writes, 1);
    assert.equal(useStore.getState().pendingSaves.p, undefined);
    assert.deepEqual(useStore.getState()._dirtyDrawingBase['d-pending'], { rev: 'rev-1', values: { title: 'v1' } });
  } finally { projectsApi.loadDrawings = originalLoad; projectsApi.saveDelta = originalSave; }
});

test('M8: unversioned-base recovery builds remarkOps so keepMyConflictValues preserves concurrent remarks', async () => {
  const shared = { id: 'r-shared', content: 'shared', createdAt: '2026-12-01T00:00:00.000Z', resolved: false };
  const mineRemark = { id: 'r-mine', content: 'my note', createdAt: '2026-12-02T00:00:00.000Z', resolved: false };
  const theirsRemark = { id: 'r-theirs', content: 'colleague note', createdAt: '2026-12-02T00:01:00.000Z', resolved: false };
  const initial = { id: 'd', customId: '001', drawingNo: 'D1', title: 't', discipline: 'Hull', assignees: ['A'], status: 'Pending', currentRound: 'A', version: 'A', manualCommentsCount: 0, manualOpenCommentsCount: 0, logs: [], remarks: [shared], statusHistory: [], rev: 'rev-1' } as Drawing;
  const serverRow = { ...initial, rev: 'rev-2', remarks: [shared, theirsRemark] };
  openProject({ id: 'p', name: 'P', conf: { reviewers: [], disciplineDefaults: {}, holidays: [], roundACycle: 14, otherRoundsCycle: 7 } as unknown as ProjectConfig, drawings: [{ ...initial, remarks: [shared, mineRemark] }] } as Project, {
    _dirtyDrawingIds: new Set(['d']), _dirtyDrawingFields: { d: new Set(['remarks']) }, _dirtyDrawingBase: { d: { rev: undefined, values: { remarks: [shared] } } },
  });
  const originalLoad = projectsApi.loadDrawings, originalLoadIfChanged = projectsApi.loadProjectIfChanged, originalTrackerIfChanged = projectsApi.loadReviewTrackerIfChanged, originalSave = projectsApi.saveDelta;
  let savedPayload: any;
  try {
    projectsApi.loadDrawings = (async () => ({ drawings: [serverRow], missing: [], reviewTracker: {} })) as typeof projectsApi.loadDrawings;
    projectsApi.loadProjectIfChanged = (async () => ({ id: 'p', name: 'P', conf: useStore.getState().data.projects[0].conf, drawings: [serverRow] })) as typeof projectsApi.loadProjectIfChanged;
    projectsApi.loadReviewTrackerIfChanged = (async () => null) as typeof projectsApi.loadReviewTrackerIfChanged;
    projectsApi.saveDelta = (async (_pid: string, payload: any) => { savedPayload = payload; return { success: true, verification: { ok: true, checked: 1, mismatched: [] }, drawings: [{ ...serverRow, rev: 'rev-3', remarks: [shared, theirsRemark, mineRemark] }] } as SaveResult; }) as typeof projectsApi.saveDelta;
    assert.equal(await useStore.getState().saveProject('p', { manual: true }), false);
    const conflictItem = useStore.getState().saveConflict?.mine?.find(v => v.drawingId === 'd' && v.field === 'remarks');
    assert.ok(conflictItem?.remarkOps, 'recovery remarks conflict must include remarkOps');
    assert.deepEqual(conflictItem!.remarkOps!.add!.map(r => r.id), ['r-mine']);
    assert.equal(await useStore.getState().keepMyConflictValues(), true);
    const ids = (savedPayload.updatedDrawings[0].remarkOps?.add || []).map((r: any) => r.id);
    assert.deepEqual(ids, ['r-mine']);
    const finalRemarks = useStore.getState().data.projects[0].drawings[0].remarks.map(r => r.id).sort();
    assert.deepEqual(finalRemarks, ['r-mine', 'r-shared', 'r-theirs']);
  } finally {
    projectsApi.loadDrawings = originalLoad;
    projectsApi.loadProjectIfChanged = originalLoadIfChanged;
    projectsApi.loadReviewTrackerIfChanged = originalTrackerIfChanged;
    projectsApi.saveDelta = originalSave;
  }
});

test('R6 recovery: a failed read-back fails the attempt instead of sending an unversioned write', async () => {
  const initial = { id: 'd', customId: '001', drawingNo: 'D1', title: 'original', discipline: 'Hull', assignees: ['A'], status: 'Pending', currentRound: 'A', version: 'A', manualCommentsCount: 0, manualOpenCommentsCount: 0, logs: [], remarks: [], statusHistory: [], rev: 'rev-1' } as Drawing;
  openProject({ id: 'p', name: 'P', conf: { reviewers: [], disciplineDefaults: {}, holidays: [], roundACycle: 14, otherRoundsCycle: 7 } as unknown as ProjectConfig, drawings: [{ ...initial, title: 'mine' }] } as Project, {
    _dirtyDrawingIds: new Set(['d']), _dirtyDrawingFields: { d: new Set(['title']) }, _dirtyDrawingBase: { d: { rev: undefined, values: { title: 'original' } } },
  });
  const originalLoad = projectsApi.loadDrawings, originalSave = projectsApi.saveDelta;
  let writes = 0;
  try {
    projectsApi.loadDrawings = (async () => { throw new TypeError('Failed to fetch'); }) as typeof projectsApi.loadDrawings;
    projectsApi.saveDelta = (async () => { writes++; return { success: true } as SaveResult; }) as typeof projectsApi.saveDelta;
    assert.equal(await useStore.getState().saveProject('p', { manual: true }), false);
    assert.equal(writes, 0, 'no PATCH without a confirmed base revision');
    const status = useStore.getState().saveStatuses.p;
    assert.equal(status?.phase, 'failed');
    assert.ok(status?.retryAt, 'the attempt is retried later');
    assert.equal(useStore.getState()._dirtyDrawingIds.has('d'), true);
    assert.equal(useStore.getState().data.projects[0].drawings[0].title, 'mine');
  } finally { projectsApi.loadDrawings = originalLoad; projectsApi.saveDelta = originalSave; }
});

test('R2 PATCH tracker: sign-offs carry their round, and a stale round drops them and refreshes the drawing', async () => {
  const f = await hubFixture();
  try {
    const initial = await f.read();
    const drawing = initial.drawings.find(d => d.rev && d.currentRound)!;
    const reviewer = 'stale_round_reviewer';
    openProject(initial, {
      reviewTracker: { [drawing.id]: { [reviewer]: { done: true, doneAt: '2026-01-01T00:00:00.000Z' } } },
      _dirtyTracker: true, _dirtyTrackerDrawingIds: new Set([drawing.id]),
    });
    const originalSave = projectsApi.saveDelta;
    const payloads: any[] = [];
    projectsApi.saveDelta = (async (id: string, payload: any, signal?: AbortSignal) => { payloads.push(structuredClone(payload)); return originalSave(id, payload, signal); }) as typeof projectsApi.saveDelta;
    try {
      // A colleague moves the drawing to the next round before this page saves its sign-off.
      f.hub.db.prepare("UPDATE drawings SET current_round='ZZ' WHERE project_id=? AND id=?").run(PROJECT, drawing.id);
      assert.equal(await useStore.getState().saveProject(PROJECT, { manual: true }), false);
      assert.deepEqual(payloads[0].trackerRounds, { [drawing.id]: drawing.currentRound });
      const state = useStore.getState();
      assert.equal(state._dirtyTrackerDrawingIds.has(drawing.id), false, 'the stale sign-off is dropped');
      assert.equal(state._dirtyTracker, false);
      assert.match(state.projectNotice?.message || '', /review round changed/);
      const row: any = f.hub.db.prepare('SELECT done FROM review_tracker WHERE project_id=? AND drawing_id=? AND reviewer_id=?').get(PROJECT, drawing.id, reviewer);
      assert.notEqual(Number(row?.done ?? 0), 1, 'nothing was written');
      for (let i = 0; i < 50 && useStore.getState().data.projects[0].drawings.find(d => d.id === drawing.id)?.currentRound !== 'ZZ'; i++) await new Promise(r => setTimeout(r, 10));
      assert.equal(useStore.getState().data.projects[0].drawings.find(d => d.id === drawing.id)?.currentRound, 'ZZ', 'the drawing was refreshed');
    } finally { projectsApi.saveDelta = originalSave; }
  } finally { await f.cleanup(); }
});
