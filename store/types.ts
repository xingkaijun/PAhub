import type {SaveStatus,RetryOptions} from '../lib/save-control';
import type { StateCreator } from 'zustand';
import type { SessionStatus } from '../services/api/sessionApi';
import type { AppData, Project, Drawing, AppSettings, ProjectConfig, ReviewTrackerData, AuditEntry, RemarkOps } from '../types';
import type { DirtyDrawingBase, DirtyDrawingFields } from '../lib/drawing-fields';
import type { DirtyConfBase } from '../lib/project-config';
import type { SentDrawingExpectation, SendVerification } from '../lib/review-tracker';
/** One field the user lost in a save conflict: their value and the one that won. */
export interface SaveConflictValue { drawingId: string; label: string; field: string; mine: unknown; theirs: unknown; remarkOps?: RemarkOps }

export interface AuditLogResult {
  entries: AuditEntry[];
  truncated: boolean;
  nextCursor?: string;
  error?: string;
}
export type BulkDrawingEdit = { id: string; changes: Partial<Drawing> };

export interface ProjectSlice {
  data: AppData;
  nextAutosaveAt: number;
  saveStatuses: Record<string,SaveStatus>;
  pendingSaves: Record<string,any>;
  saveProjectAttempt: (projectId:string)=>Promise<boolean>;
  /** Local recovery copies are not selectable workspaces and are never submitted without renewed access. */
  membershipRecovery: Record<string, { project: Project; tracker: ReviewTrackerData }>;
  isLoading: boolean;
  error: string | null;
  activeProjectId: string | null;
  hasUnsavedChanges: () => boolean;
  getUnsavedChangesCount: () => number;
  addProject: (name: string) => void;
  deleteProject: (projectId: string) => void;
  setActiveProject: (projectId: string) => void;
  updateSettings: (settings: Partial<AppSettings>) => void;
  addDrawing: (drawing: Drawing) => void;
  updateDrawing: (id: string, updates: Partial<Drawing>) => void;
  deleteDrawing: (id: string) => void;
  addRemark: (drawingId: string, content: string) => void;
  deleteRemark: (drawingId: string, remarkId: string) => void;
  batchUpdateDrawings: (updates: {
    id: string;
    changes: Partial<Drawing>;
  }[]) => void;
  resetAllAssignees: () => void;
  bulkImportDrawings: (drawings: Drawing[]) => void;
  saveActiveProject: (password: string) => Promise<boolean>;
  saveProject: (projectId: string, options?: RetryOptions) => Promise<boolean>;
  fetchGlobalSettings: () => Promise<void>;
  fetchProjectList: () => Promise<void>;
  loadProject: (projectId: string, _legacyPassword?: string, signal?: AbortSignal) => Promise<void>;
  refreshProjectPreservingDirty: (projectId: string) => Promise<number>;
  /** Refetch only these drawings (drawing-changed) and merge them like a full refresh would, keeping unsaved edits. */
  refreshDrawingsPreservingDirty: (projectId: string, drawingIds: string[]) => Promise<number>;
  testConnection: (url: string, user: string, pass: string, proxyUrl?: string) => Promise<{
    success: boolean;
    message: string;
  }>;
  updateProjectConfig: (projectId: string, updates: Partial<ProjectConfig>) => void;
  restoreProject: (project: Project, tracker?: ReviewTrackerData) => boolean;
  toggleRemarkStatus: (drawingId: string, remarkId: string) => void;
  loadAuditLog: (projectId: string, fromISO: string, toISO: string, cursor?: string) => Promise<AuditLogResult>;
  _dirtyDrawingIds: Set<string>;
  _dirtyDrawingFields: DirtyDrawingFields;
  _dirtyDrawingBase: DirtyDrawingBase;
  saveConflict: { message: string; drawingIds: string[]; at: number; projectId?: string; mine?: SaveConflictValue[] } | null;
  clearSaveConflict: () => void;
  /** Re-applies the user's own values from the last drawing conflict on top of the latest server copy, then saves. */
  keepMyConflictValues: () => Promise<boolean>;
  /** Throws away this browser's unsaved edits for the project and loads the server copy. */
  discardUnsavedChanges: (projectId: string) => Promise<void>;
  /** The last bulk change (batch status, command bar), kept so it can be undone in one click. */
  bulkUndo: { projectId: string; label: string; before: BulkDrawingEdit[]; after: BulkDrawingEdit[]; batchId?: string } | null;
  bulkBusy: boolean;
  /** Applies bulk changes and remembers the previous values of the changed fields for undo. */
  applyBulkChange: (label: string, updates: BulkDrawingEdit[]) => Promise<number>;
  undoBulkChange: () => Promise<number>;
  clearBulkUndo: () => void;
  /** Shown when the server answers 404 for a project (deleted, or never saved). */
  projectNotice: { message: string; projectId: string; at: number; requiresReload?: boolean } | null;
  clearProjectNotice: () => void;
  _deletedDrawingIds: Set<string>;
  _deletedDrawingRevisions: Record<string,string>;
  _dirtyConf: boolean;
  _dirtyConfKeys: Set<keyof ProjectConfig>;
  _dirtyConfBase: DirtyConfBase;
}
export interface ReviewTrackerSlice {
  trackerWrites: Record<string, {projectId:string; drawingId:string; assignee:string; actorId?:string; round?:string; done:boolean; doneAt?:string; phase:'saving'|'failed'; reason?:string}>;
  retryTrackerWrite: (key:string) => Promise<boolean>;
  reviewTracker: ReviewTrackerData;
  /** force: read even if this page already loaded the tracker for this project (manual refresh). */
  loadReviewTracker: (projectId: string, force?: boolean) => Promise<void>;
  toggleAssigneeDone: (drawingId: string, assignee: string) => void;
  clearTrackerForDrawings: (drawingIds: string[]) => void;
  verifySentDrawings: (projectId: string, expected: SentDrawingExpectation[]) => Promise<SendVerification>;
  _dirtyTracker: boolean;
  _dirtyTrackerDrawingIds: Set<string>;
}
export interface UiSlice {
  session: SessionStatus | null;
  can: (capability: string) => boolean;
  viewMode: 'list' | 'board';
  setViewMode: (mode: 'list' | 'board') => void;
  filterQuery: string;
  setFilterQuery: (query: string) => void;
  isEditMode: boolean;
  /** Ask the server whether this browser holds an administrator session; mirrors it into isEditMode. */
  refreshSession: () => Promise<void>;
  /** Exchange the administrator password for a server session. */
  loginAdmin: (password: string) => Promise<boolean>;
  /** Clear the server session, then the local mirror. */
  logoutAdmin: () => Promise<void>;
  /** Mirror a server session answer without changing the server. */
  applySession: (admin: boolean) => void;
  clearError: () => void;
}
export interface PresenceSlice {
  pcfPresence: Record<string, number>;
  refreshPcfPresence: (projectId: string) => Promise<void>;
  adminPresence: {
    isOnline: boolean;
    lastSeen?: string;
  };
  _heartbeatTimer: ReturnType<typeof setInterval> | null;
  startEditingPresence: () => void;
  stopEditingPresence: () => void;
  refreshAdminPresence: (projectId: string) => Promise<void>;
}
export type AppState = ProjectSlice & ReviewTrackerSlice & UiSlice & PresenceSlice;
export type SliceCreator<T> = StateCreator<AppState, [
], [
], T>;
