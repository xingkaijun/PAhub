import {withSaveTimeout} from '../lib/save-control';
import type { Project, ReviewTrackerData } from '../types';
import { isProjectNotFound, projectsApi } from '../services/api/projectsApi';
import { ApiError } from '../services/api/apiClient';
import { mergeReviewTracker, clearReviewTracker, verifySentState, type SentDrawingExpectation, type SendVerification } from '../lib/review-tracker';
import type { ReviewTrackerSlice, SliceCreator } from './types';
// A late sign-off for a review round that has already ended is the one rejection that can never become valid.
const isStaleRoundRejection = (error: unknown): error is ApiError => error instanceof ApiError && error.status === 409 && (error.data as { code?: unknown } | undefined)?.code === 'TRACKER_ROUND_STALE';
export const createReviewTrackerSlice: SliceCreator<ReviewTrackerSlice> = (set, get) => {
  let trackerLoadedFor: string | null = null;
  let trackerRequest = 0;
  // After a stale-round rejection refresh only this drawing and its sign-offs from the server;
  // server-owned round/status fields must win even when the drawing has other unsaved edits.
  const refreshAfterStaleRound = async (projectId: string, drawingId: string) => {
    try {
      const remote = await projectsApi.loadDrawings(projectId, [drawingId]);
      const drawing = remote.drawings?.find(item => String(item.id) === drawingId);
      set(state => {
        if (state.activeProjectId !== projectId) return state;
        const remoteEntry = remote.reviewTracker && Object.hasOwn(remote.reviewTracker, drawingId) ? remote.reviewTracker[drawingId] : {};
        const reviewTracker = mergeReviewTracker(state.reviewTracker, { ...state.reviewTracker, [drawingId]: remoteEntry }, state._dirtyTrackerDrawingIds, state._dirtyTracker);
        if (!drawing) return { reviewTracker };
        const isDirty = state._dirtyDrawingIds.has(drawingId);
        const dirtyFields = state._dirtyDrawingFields[drawingId];
        const patch: Record<string, unknown> = {};
        for (const field of ['status', 'currentRound', 'reviewDeadline', 'statusHistory', 'version', 'manualCommentsCount', 'manualOpenCommentsCount'] as const) {
          if (Object.hasOwn(drawing, field)) patch[field] = drawing[field];
        }
        // Refresh rev on clean drawings so a subsequent Send All doesn't 409 on the old round's rev;
        // leave rev untouched when local edits exist so their conflict base stays intact.
        if (!isDirty && Object.hasOwn(drawing, 'rev')) patch.rev = drawing.rev;
        if ((!isDirty || (dirtyFields && !dirtyFields.has('assignees'))) && Object.hasOwn(drawing, 'assignees')) patch.assignees = drawing.assignees;
        return {
          reviewTracker,
          data: { ...state.data, projects: state.data.projects.map(project => project.id !== projectId ? project : { ...project, drawings: project.drawings.map(row => row.id === drawingId ? { ...row, ...patch } : row) }) },
        };
      });
    } catch { /* Offline: the notice already explains the stale mark; the next live refresh updates the page. */ }
  };
  return {
  trackerWrites: {},
  retryTrackerWrite: async (key: string) => {
    const intent = get().trackerWrites[key];
    if (!intent || intent.phase === 'saving') return false;
    const session = get().session;
    if (intent.actorId && intent.actorId !== session?.user?.id) return false;
    const update = (phase: 'saving' | 'failed', reason?: string) => set(state => ({trackerWrites:{...state.trackerWrites,[key]:{...intent,phase,reason}}}));
    update('saving');
    let writeError: unknown;
    try { await withSaveTimeout(signal => projectsApi.saveReviewTracker(intent.projectId, {[intent.drawingId]:{[intent.assignee]:{done:intent.done,doneAt:intent.doneAt}}}, signal, intent.round ? {[intent.drawingId]: intent.round} : undefined)); }
    catch (error) { writeError = error; }
    // A sign-off bound to an older round must not stay pending: tell the user, drop the obsolete intent and
    // refresh that drawing and its sign-offs. The mark was not applied, so this save attempt reports failure;
    // the next save no longer carries the stale intent. Other errors keep the ordinary retry/read-back path.
    if (isStaleRoundRejection(writeError)) {
      set(state => { const trackerWrites = {...state.trackerWrites}; delete trackerWrites[key]; return {
        trackerWrites,
        projectNotice: { message: 'The review round changed before this sign-off was saved, so it was not applied. The drawing and tracker were refreshed.', projectId: intent.projectId, at: Date.now() },
      }; });
      void refreshAfterStaleRound(intent.projectId, intent.drawingId);
      return false;
    }
    // The PUT may have committed even when its response was lost. A fresh read is authoritative.
    try {
      const remote = await withSaveTimeout(signal => projectsApi.loadReviewTracker(intent.projectId, signal));
      const mark = remote[intent.drawingId]?.[intent.assignee];
      if (!!mark?.done !== intent.done) throw Error('Read-back does not confirm the requested mark');
      set(state => {
        const trackerWrites = {...state.trackerWrites}; delete trackerWrites[key];
        return {trackerWrites, ...(state.activeProjectId === intent.projectId ? {reviewTracker:{...state.reviewTracker,[intent.drawingId]:{...state.reviewTracker[intent.drawingId],[intent.assignee]:mark || {done:false}}}} : {})};
      });
      return true;
    } catch (error) { update('failed', 'Awaiting confirmation: '+String(writeError || error)); return false; }
  },
  reviewTracker: {},
  loadReviewTracker: async (projectId: string, force = false) => {
    // In the hub build the project's live stream keeps the tracker current after the first load, so a tab
    // mounting (Inventory <-> Tracker) does not need to read it again; the Refresh button passes force.
    if (!force && import.meta.env.MODE === 'hub' && trackerLoadedFor === projectId)
      return;
    const project = get().data.projects.find(p => p.id === projectId);
    if (!project)
      return;
    const request = ++trackerRequest;
    try {
      const remote = await projectsApi.loadReviewTracker(project.id);
      if (request !== trackerRequest || get().activeProjectId !== projectId) return;
      const { reviewTracker: localTracker, _dirtyTrackerDrawingIds } = get();
      const merged = mergeReviewTracker(localTracker, remote || {}, _dirtyTrackerDrawingIds);
      set({ reviewTracker: merged });
      trackerLoadedFor = projectId;
    }
    catch (e) {
      console.warn('loadReviewTracker failed', e);
    }
  },
  toggleAssigneeDone: (drawingId: string, assignee: string) => {
    const session=get().session;
    const projectId=get().activeProjectId;if(!projectId)return;
    const drawing=get().data.projects.find(p=>p.id===projectId)?.drawings.find(d=>d.id===drawingId);
    if(session?.mode==='kjx') {
      const elevated=session.user?.role==='admin'||session.user?.role==='manager';
      if(!drawing || (assignee!=='__approved__' && !drawing.assignees.includes(assignee)) || (!elevated && (session.user?.role!=='reviewer'||session.user.id!==assignee))) return;
    }
    const current = get().reviewTracker[drawingId]?.[assignee];
    const newDone = !current?.done;
    const doneAt = newDone ? new Date().toISOString() : undefined;
    // Bind the mark to the round the page is showing; a retry after the round moved on is rejected by the server.
    const round = typeof drawing?.currentRound==='string' && drawing.currentRound ? drawing.currentRound : undefined;
    const key=JSON.stringify([projectId,drawingId,assignee]);
    if(get().trackerWrites[key])return;
    set(state=>({trackerWrites:{...state.trackerWrites,[key]:{projectId,drawingId,assignee,done:newDone,doneAt,actorId:session?.user?.id,round,phase:'failed'}}}));
    void get().retryTrackerWrite(key);
  },
  clearTrackerForDrawings: (drawingIds: string[]) => {
    if (!drawingIds || drawingIds.length === 0)
      return;
    set(state => {
      const cleared = clearReviewTracker(state.reviewTracker, drawingIds);
      if (!cleared.changedIds.length)
        return state;
      const nextDirtyIds = new Set(state._dirtyTrackerDrawingIds);
      cleared.changedIds.forEach(id => nextDirtyIds.add(id));
      return {
        reviewTracker: cleared.tracker,
        _dirtyTracker: true,
        _dirtyTrackerDrawingIds: nextDirtyIds,
      };
    });
  },
  verifySentDrawings: async (projectId: string, expected: SentDrawingExpectation[]) => {
    const empty: SendVerification = { ok: true, mismatchedDrawings: [], mismatchedTracker: [] };
    if (!expected || expected.length === 0)
      return empty;
    const { data } = get();
    const project = data.projects.find(p => p.id === projectId);
    if (!project)
      return { ...empty, ok: false, error: 'Project not found locally' };
    let remoteProject: Project;
    let remoteTracker: ReviewTrackerData;
    try {
      [remoteProject, remoteTracker] = await Promise.all([
        projectsApi.loadProject(project),
        projectsApi.loadReviewTracker(project.id),
      ]);
    }
    catch (err: any) {
      set(state=>({_dirtyDrawingIds:new Set([...state._dirtyDrawingIds,...expected.map(item=>item.id)]),_dirtyTracker:true,_dirtyTrackerDrawingIds:new Set([...state._dirtyTrackerDrawingIds,...expected.map(item=>item.id)])}));
      // loadProject 在服务器 404 时抛 ProjectNotFoundError
      if (isProjectNotFound(err))
        return { ...empty, ok: false, error: 'Project missing on server' };
      // 回读失败只说明"无法确认"，写入本身可能是成功的
      return { ...empty, ok: false, error: err?.message || 'Read-back request failed' };
    }
    const { failedIds, ...verification } = verifySentState(remoteProject, remoteTracker, expected);
    if (failedIds.length > 0) {
      set(state => {
        const nextDirty = new Set(state._dirtyDrawingIds);
        const nextDirtyTracker = new Set(state._dirtyTrackerDrawingIds);
        failedIds.forEach(id => { nextDirty.add(id); nextDirtyTracker.add(id); });
        return {
          _dirtyDrawingIds: nextDirty,
          _dirtyTracker: true,
          _dirtyTrackerDrawingIds: nextDirtyTracker,
        };
      });
    }
    return verification;
  },
  _dirtyTracker: false,
  _dirtyTrackerDrawingIds: new Set<string>()
  };
};
