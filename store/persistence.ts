import {createJSONStorage} from 'zustand/middleware';
import {recoveryStorage} from '../lib/local-storage';
import type { PersistOptions } from 'zustand/middleware';
import type { Drawing, Project } from '../types';
import type { AppState } from './types';
import type { SaveStatus } from '../lib/save-control';
import { normalizeProjectDrawingIds, stripProjectPayload, withoutProjectSecrets } from '../lib/project';
const safeConfKeys = (keys: unknown): string[] => Array.isArray(keys) ? keys.filter((key): key is string => typeof key === 'string' && !/password/i.test(key)) : [];
// Session/validation failures are runtime gates, not durable recovery state.
// Apply on both write and read so existing version-2 localStorage is repaired.
const recoverableStatuses = (statuses: Record<string, SaveStatus> = {}) => Object.fromEntries(
  Object.entries(statuses).filter(([, status]) => !status.failure || !['forbidden', 'login', 'oversize', 'invalid'].includes(status.failure))
);
const generateId = () => Math.random().toString(36).substr(2, 9);
// Keep version 2 and its serialized Sets compatible with already-open/local pages.
export const persistenceOptions: PersistOptions<AppState, any> = {
  name: 'pahub-storage',
  storage: createJSONStorage(() => recoveryStorage),
  partialize: (state) => ({
    data: {
      ...state.data,
      settings: { ...state.data.settings, companyCalendar: undefined },
      projects: state.data.projects.map(project => stripProjectPayload(project, project.id === state.activeProjectId)),
    },
    membershipRecovery: state.membershipRecovery,
    saveStatuses: Object.fromEntries(Object.entries(recoverableStatuses(state.saveStatuses)).map(([id,status])=>[id,status.phase==='saving'?{...status,phase:'failed',failure:'network',reason:'Save confirmation interrupted',retryAt:Date.now()+3000}:status])),
    pendingSaves: withoutProjectSecrets(state.pendingSaves),
    activeProjectId: state.activeProjectId,
    trackerWrites: Object.fromEntries(Object.entries(state.trackerWrites).map(([key,intent])=>[key,{...intent,phase:'failed',reason:intent.reason || 'Awaiting confirmation after reload'}])),
    reviewTracker: state.reviewTracker,
    _dirtyDrawingIds: [...state._dirtyDrawingIds],
    _deletedDrawingIds: [...state._deletedDrawingIds],
    _deletedDrawingRevisions: state._deletedDrawingRevisions,
    _dirtyDrawingFields: Object.fromEntries(Object.entries(state._dirtyDrawingFields).map(([id, fields]) => [id, [...fields]])),
    _dirtyDrawingBase: state._dirtyDrawingBase,
    _dirtyConf: state._dirtyConf && (state._dirtyConfKeys.size === 0 || safeConfKeys([...state._dirtyConfKeys]).length > 0),
    _dirtyConfKeys: safeConfKeys([...state._dirtyConfKeys]),
    _dirtyConfBase: withoutProjectSecrets(state._dirtyConfBase),
    _dirtyTracker: state._dirtyTracker,
    _dirtyTrackerDrawingIds: Array.from(state._dirtyTrackerDrawingIds),
  }),
  version: 2,
  migrate: (persistedState: any) => {
    if (!persistedState?.data?.projects)
      return persistedState;
    const dirtyTrackerDrawingIds = persistedState._dirtyTrackerDrawingIds;
    return {
      ...persistedState,
      data: {
        ...persistedState.data,
        projects: persistedState.data.projects.map((p: Project) => normalizeProjectDrawingIds(p, generateId)),
      },
      // 兼容历史持久化格式，确保运行态始终拿到 Set
      _dirtyTrackerDrawingIds: dirtyTrackerDrawingIds instanceof Set
        ? dirtyTrackerDrawingIds
        : new Set(Array.isArray(dirtyTrackerDrawingIds) ? dirtyTrackerDrawingIds : []),
    };
  },
  merge: (persistedState: any, currentState) => ({
    ...currentState,
    ...persistedState,
    data: persistedState?.data
      ? {
        ...currentState.data,
        ...persistedState.data,
        settings: { ...currentState.data.settings, ...persistedState.data.settings, companyCalendar: undefined },
        projects: Array.isArray(persistedState.data.projects)
          ? persistedState.data.projects.map((p: Project) => normalizeProjectDrawingIds(p, generateId))
          : currentState.data.projects,
      }
      : currentState.data,
    saveStatuses: recoverableStatuses(persistedState?.saveStatuses),
    pendingSaves: Object.fromEntries(Object.entries(persistedState?.pendingSaves || {}).map(([id,pending]:[string,any])=>[id,{...pending,project:normalizeProjectDrawingIds(pending.project,generateId)}])),
    _dirtyDrawingIds: new Set(persistedState?._dirtyDrawingIds || []),
    _deletedDrawingIds: new Set(persistedState?._deletedDrawingIds || []),
    _deletedDrawingRevisions: persistedState?._deletedDrawingRevisions ?? {},
    _dirtyDrawingFields: Object.fromEntries(Object.entries(persistedState?._dirtyDrawingFields || {}).map(([id, fields]) => [id, new Set(fields as (keyof Drawing)[])])),
    _dirtyConf: Boolean(persistedState?._dirtyConf) && (!Array.isArray(persistedState?._dirtyConfKeys) || persistedState._dirtyConfKeys.length === 0 || safeConfKeys(persistedState._dirtyConfKeys).length > 0),
    _dirtyConfKeys: new Set(safeConfKeys(persistedState?._dirtyConfKeys)),
    _dirtyConfBase: persistedState?._dirtyConfBase && typeof persistedState._dirtyConfBase === 'object' ? withoutProjectSecrets(persistedState._dirtyConfBase) : {},
    _dirtyDrawingBase: persistedState?._dirtyDrawingBase && typeof persistedState._dirtyDrawingBase === 'object' ? persistedState._dirtyDrawingBase : {},
    _dirtyTrackerDrawingIds: persistedState?._dirtyTrackerDrawingIds instanceof Set
      ? persistedState._dirtyTrackerDrawingIds
      : new Set(Array.isArray(persistedState?._dirtyTrackerDrawingIds) ? persistedState._dirtyTrackerDrawingIds : []),
  }),
};
