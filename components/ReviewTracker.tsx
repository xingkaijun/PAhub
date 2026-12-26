import { apiClient, ApiError } from '../services/api/apiClient';
import { pcfApi } from '../services/api/pcfApi';

import React, { useEffect, useMemo, useRef, useState } from 'react';
import { useStore } from '../store';
import {
  RefreshCw,
  CheckCircle2,
  Circle,
  ClipboardCheck,
  Search,
  ChevronDown,
  ChevronRight,
  Lock,
  Unlock,
  Send,
  Award,
  FileSpreadsheet,
  Download,
  Columns2,
  Rows3,
  Clock,
  X,
} from 'lucide-react';
import { format } from 'date-fns';
import { reviewDeadlineDateKey, reviewDeadlineDays } from '../lib/deadline';
import { createClientUuid } from '../lib/client-uuid';
import type { Drawing, Project, ReviewTrackerData } from '../types';
import { AdminLoginDialog } from './AdminLoginDialog';
import { buildReviewTrackerCsv } from '../lib/tracker-csv';
import { ShipyardPanel } from './ShipyardPanel';
import { WorkbenchCard, WorkbenchCardGrid } from './nbins/WorkbenchCard';
import { EmptyState } from './nbins/EmptyState';
import { useToast } from './nbins/Toast';
import { drawingMatchesSearch } from '../lib/drawing-search';
import { recallView, rememberView } from '../lib/view-memory';
import { mergeProjectPreservingDirty } from '../lib/merge-project';
import { SAVE_TIMEOUT_MS, withSaveTimeout } from '../lib/save-control';
import { MAX_SEND_ALL_DRAWINGS, type SendAllRow } from '../lib/send-all';
import {
  legacyArchiveChunks,
  readStoredSendBatch,
  sameSendAllRows,
  validateSendAllRows,
  type SendAllResponse,
  type StoredSendBatch,
} from '../lib/send-all-client';

const ADMIN_REQUIRED = 'Administrator permission required';

const REVIEW_TRACKER_LAYOUT_STORAGE_KEY = 'review-tracker-layout-single-column';

type FocusFilter = 'all' | 'ready' | 'pending' | 'approved';
type SendPhase = 'saving' | 'sending' | 'packing' | null;
type TrackerViewState = {
  filterText: string;
  showUrgeOnly: boolean;
  focusFilter: FocusFilter;
  selectedIds: ReadonlySet<string> | null;
};

const sendBatchKey = (projectId: string, actorId?: string) =>
  'pahub.lastSendBatch.' + projectId + (actorId ? '.actor.' + encodeURIComponent(actorId) : '');
function readSendBatch(projectId: string | null | undefined, actorId?: string): StoredSendBatch | null {
  if (!projectId) return null;
  const keys = actorId ? [sendBatchKey(projectId, actorId), sendBatchKey(projectId)] : [sendBatchKey(projectId)];
  for (const key of keys) {
    try {
      const batch = readStoredSendBatch(JSON.parse(localStorage.getItem(key) || 'null'), projectId);
      if (!batch) continue;
      if (actorId && batch.actorId !== actorId) {
        // Named KJX accounts may only replay their own batches; ownerless legacy archives are download-only.
        if (batch.actorId || batch.state === 'pending') continue;
      }
      return batch;
    } catch { /* try the next storage location */ }
  }
  return null;
}
function writeSendBatch(batch: StoredSendBatch | null, projectId: string, actorId?: string) {
  try {
    const key = sendBatchKey(projectId, actorId || batch?.actorId);
    if (batch) localStorage.setItem(key, JSON.stringify(batch));
    else localStorage.removeItem(key);
  } catch { /* storage full or blocked: the batch still lives for this page */ }
}

function classifyReviewDrawings(project: Project | undefined, reviewTracker: ReviewTrackerData, view: Omit<TrackerViewState, 'selectedIds'>) {
  if (!project) return { ready: [] as Drawing[], pending: [] as Drawing[] };
  const reviewing = project.drawings.filter(drawing => drawing.status === 'Reviewing');
  const nameOf = (id: string) => project.conf?.reviewers?.find(reviewer => reviewer.id === id)?.name;
  const filtered = view.filterText.trim()
    ? reviewing.filter(drawing => drawingMatchesSearch(drawing, view.filterText, nameOf))
    : reviewing;
  const ready: Drawing[] = [];
  const pending: Drawing[] = [];
  filtered.forEach(drawing => {
    const marks = reviewTracker[drawing.id] || {};
    const assignees = drawing.assignees || [];
    const allDone = assignees.length > 0 && assignees.every(assignee => marks[assignee]?.done);
    const isOverdue = (reviewDeadlineDays(drawing.reviewDeadline) ?? 0) < 0;

    if (view.showUrgeOnly) {
      if (isOverdue) {
        if (allDone) ready.push(drawing);
        else pending.push(drawing);
      }
      return;
    }
    if (view.focusFilter === 'ready') {
      if (allDone) ready.push(drawing);
      return;
    }
    if (view.focusFilter === 'pending') {
      if (!allDone) pending.push(drawing);
      return;
    }
    if (view.focusFilter === 'approved') {
      if (allDone && marks.__approved__?.done) ready.push(drawing);
      return;
    }
    if (allDone) ready.push(drawing);
    else pending.push(drawing);
  });

  ready.sort((a, b) => {
    const readyTime = (drawing: Drawing) => {
      const marks = reviewTracker[drawing.id] || {};
      const assignees = drawing.assignees || [];
      if (assignees.length === 0) return 0;
      const doneTimes = assignees
        .map(assignee => marks[assignee]?.doneAt)
        .filter(Boolean)
        .map(date => new Date(date as string).getTime());
      return doneTimes.length ? Math.max(...doneTimes) : 0;
    };
    return readyTime(b) - readyTime(a);
  });
  return { ready, pending };
}

function selectedReadyFor(project: Project | undefined, reviewTracker: ReviewTrackerData, view: TrackerViewState) {
  const { ready } = classifyReviewDrawings(project, reviewTracker, {
    filterText: view.filterText,
    showUrgeOnly: view.showUrgeOnly,
    focusFilter: view.focusFilter,
  });
  return view.selectedIds === null ? ready : ready.filter(drawing => view.selectedIds!.has(drawing.id));
}

function sameDrawingOrder(left: Drawing[], right: Drawing[]) {
  return left.length === right.length && left.every((drawing, index) => drawing.id === right[index]?.id);
}

export interface ReviewTrackerProps {
  /** App-level logout that also re-locks password-protected projects; falls back to the store action. */
  onLogoutAdmin?: () => void | Promise<void>;
}

export const ReviewTracker: React.FC<ReviewTrackerProps> = ({ onLogoutAdmin }) => {
  const toast = useToast();
  const session = useStore(state => state.session);
  const can = useStore(state => state.can);
  const canTracker = session?.mode !== 'kjx' || can('drawing.update');
  const canSend = session?.mode !== 'kjx' || can('drawing.update');
  const {
    data,
    activeProjectId,
    reviewTracker,
    trackerWrites,
    loadReviewTracker,
    toggleAssigneeDone,
    retryTrackerWrite,
    saveProject,
    isEditMode,
    logoutAdmin,
  } = useStore();
  const [showAdminLogin, setShowAdminLogin] = useState(false);

  const currentProject = data.projects.find(p => p.id === activeProjectId);
  const canMark = (assignee: string) =>
    session?.mode !== 'kjx'
      ? isEditMode
      : can('drawing.update') ||
        (session.user?.role === 'reviewer' && session.user.id === assignee && !assignee.startsWith('manual-'));
  const assigneeName = (id: string) =>
    session?.mode === 'kjx' ? currentProject?.conf?.reviewers?.find(r => r.id === id)?.name || id : id;

  const trackerViewKey = 'tracker.' + (activeProjectId || '');
  const initialView = recallView(trackerViewKey, { text: '', ready: true, urge: false, focus: 'all' as FocusFilter });
  const [filterText, setFilterText] = useState(initialView.text);
  const [showReady, setShowReady] = useState(initialView.ready);
  const [showUrgeOnly, setShowUrgeOnly] = useState(initialView.urge);
  const [focusFilter, setFocusFilter] = useState<FocusFilter>(initialView.focus);
  useEffect(() => { rememberView(trackerViewKey, { text: filterText, ready: showReady, urge: showUrgeOnly, focus: focusFilter }); }, [trackerViewKey, filterText, showReady, showUrgeOnly, focusFilter]);
  const currentActorId = session?.mode === 'kjx' ? session.user?.id : undefined;
  const [sendPhase, setSendPhase] = useState<SendPhase>(null);
  // Kept per project/actor in localStorage, so a failed or interrupted batch can resume with the same id after reload.
  const [lastSendBatch, setLastSendBatchState] = useState<StoredSendBatch | null>(() => readSendBatch(activeProjectId, currentActorId));
  const rememberBatch = (batch: StoredSendBatch | null, projectId: string, actorId = currentActorId) => {
    writeSendBatch(batch, projectId, batch?.actorId ?? actorId);
    if (useStore.getState().activeProjectId === projectId) setLastSendBatchState(batch);
  };
  useEffect(() => {
    setLastSendBatchState(readSendBatch(activeProjectId, currentActorId));
    setManualSelection(null);
  }, [activeProjectId, currentActorId]);
  const sendBusy = useRef(false);
  const [packError, setPackError] = useState<string | null>(null);
  const [manualSelection, setManualSelection] = useState<Set<string> | null>(null);
  const isSending = sendPhase !== null;
  const activeSendBatch = lastSendBatch?.projectId === activeProjectId ? lastSendBatch : null;
  const usableSendBatch = activeSendBatch && !(session?.mode === 'kjx' && activeSendBatch.state === 'pending' && activeSendBatch.actorId !== currentActorId)
    ? activeSendBatch
    : null;
  const pendingSendBatch = usableSendBatch?.state === 'pending' ? usableSendBatch : null;
  const [isSingleColumn, setIsSingleColumn] = useState(() => {
    if (typeof window === 'undefined') return false;
    return window.localStorage.getItem(REVIEW_TRACKER_LAYOUT_STORAGE_KEY) === 'true';
  });

  // approved 标记：通过 reviewTracker 持久化（使用特殊 key '__approved__'）
  const isApprovedMark = (drawingId: string) => reviewTracker[drawingId]?.['__approved__']?.done ?? false;

  // 进入页面时自动加载追踪数据
  useEffect(() => {
    if (activeProjectId) {
      loadReviewTracker(activeProjectId);
    }
  }, [activeProjectId]);

  useEffect(() => {
    if (typeof window === 'undefined') return;
    window.localStorage.setItem(REVIEW_TRACKER_LAYOUT_STORAGE_KEY, String(isSingleColumn));
  }, [isSingleColumn]);

  // 只显示 Reviewing 状态的图纸
  const reviewingDrawings = useMemo(() => {
    if (!currentProject) return [];
    return currentProject.drawings.filter(d => d.status === 'Reviewing');
  }, [currentProject]);

  // 按筛选与 ready / not ready 分组
  const { ready: readyDrawings, pending: pendingDrawings } = useMemo(
    () => classifyReviewDrawings(currentProject, reviewTracker, { filterText, showUrgeOnly, focusFilter }),
    [currentProject, reviewTracker, filterText, showUrgeOnly, focusFilter],
  );
  const selectedReadyDrawings = useMemo(
    () => readyDrawings.filter(drawing => manualSelection === null || manualSelection.has(drawing.id)),
    [readyDrawings, manualSelection],
  );
  const selectedReadyCount = selectedReadyDrawings.length;
  const sendLimitExceeded = selectedReadyCount > MAX_SEND_ALL_DRAWINGS;

  const toggleReadySelection = (drawingId: string) => {
    if (isSending) return;
    setManualSelection(current => {
      const next = current === null ? new Set(readyDrawings.map(drawing => drawing.id)) : new Set(current);
      if (next.has(drawingId)) next.delete(drawingId);
      else next.add(drawingId);
      return next;
    });
  };

  // 统计概览
  const stats = useMemo(() => {
    const totalDrawings = reviewingDrawings.length;
    let allDoneCount = 0;
    let overdueCount = 0;
    let approvedCount = 0;
    const now = new Date();
    reviewingDrawings.forEach(d => {
      const trackerEntry = reviewTracker[d.id] || {};
      const assignees = d.assignees || [];
      const allDone = assignees.length > 0 && assignees.every(a => trackerEntry[a]?.done);
      if (allDone) {
        allDoneCount++;
        if (trackerEntry['__approved__']?.done) approvedCount++;
      }
      if ((reviewDeadlineDays(d.reviewDeadline, now) ?? 0) < 0) {
        overdueCount++;
      }
    });
    return {
      totalDrawings,
      allDoneCount,
      pendingCount: totalDrawings - allDoneCount,
      overdueCount,
      approvedCount,
    };
  }, [reviewingDrawings, reviewTracker]);

  const handleRefresh = () => {
    if (activeProjectId) loadReviewTracker(activeProjectId, true);
  };

  // 导出当前筛选结果为 CSV（全英文，带 UTF-8 BOM，Excel/WPS 双击直接打开，无格式警告）
  const handleExportExcel = () => {
    const rows = [...readyDrawings, ...pendingDrawings];
    if (rows.length === 0) {
      toast.info('No drawings to export for the current filter.');
      return;
    }

    // ID 列是自定义编号，Drawing No 列是真正的图号（lib/tracker-csv.ts）
    const csv = buildReviewTrackerCsv(rows, reviewTracker);

    // UTF-8 BOM 确保 Excel 正确识别编码（含中文负责人姓名）
    const blob = new Blob(['\uFEFF', csv], { type: 'text/csv;charset=utf-8;' });
    const projectName = currentProject?.conf?.displayName || currentProject?.name || 'Project';
    const safeName = projectName.replace(/[\\/:*?"<>|]/g, '_');
    const link = document.createElement('a');
    link.href = URL.createObjectURL(blob);
    link.download = `${safeName}_Review_List_${format(new Date(), 'yyyyMMdd_HHmm')}.csv`;
    link.click();
    URL.revokeObjectURL(link.href);
    toast.success(`Exported ${rows.length} drawing(s) to CSV.`);
  };

  const downloadBatch = async (projectId: string, drawingIds: string[], batchId: string) => {
    const { blob, filename } = await pcfApi.exportBatch(projectId, {
      drawingIds,
      batchId,
      clientId: localStorage.getItem('pahub.clientId') || 'send-all',
      clientName: localStorage.getItem('pahub.clientName') || 'PAPC Send All',
    });
    const url = URL.createObjectURL(blob);
    const link = document.createElement('a');
    link.href = url;
    link.download = filename;
    document.body.appendChild(link);
    link.click();
    link.remove();
    setTimeout(() => URL.revokeObjectURL(url), 1000);
    return filename;
  };

  const waitForTrackerWrites = async (projectId: string) => {
    const deadline = Date.now() + SAVE_TIMEOUT_MS;
    while (Date.now() < deadline) {
      const state = useStore.getState();
      if (state.activeProjectId !== projectId) return false;
      const saving = Object.values(state.trackerWrites).some(intent => intent.projectId === projectId && intent.phase === 'saving');
      if (!saving) return true;
      await new Promise(resolve => setTimeout(resolve, 25));
    }
    return false;
  };

  const saveChangesBeforeSend = async (projectId: string) => {
    if (!await waitForTrackerWrites(projectId)) {
      if (useStore.getState().activeProjectId === projectId) {
        setPackError('A sign-off save is still in progress or timed out. Wait for it to finish, then try Send All again. Nothing was sent.');
      }
      return false;
    }
    if (useStore.getState().activeProjectId !== projectId) return false;
    let saved = false;
    try {
      saved = await saveProject(projectId, { manual: true });
    } catch (error: any) {
      saved = false;
      if (useStore.getState().activeProjectId === projectId) {
        setPackError('Saving pending changes failed: ' + (error?.message || 'unknown error') + '. Nothing was sent.');
      }
    }
    if (!saved) {
      if (useStore.getState().activeProjectId === projectId) {
        setPackError('Save pending changes before Send All. Nothing was sent; fix the save error and try again.');
      }
      return false;
    }
    if (useStore.getState().activeProjectId !== projectId) return false;
    return true;
  };

  const applySendAllReceipt = async (batch: StoredSendBatch, response: SendAllResponse) => {
    if (useStore.getState().activeProjectId !== batch.projectId) return false;
    const submittedRev = new Map(batch.rows.map(row => [row.id, row.rev]));
    const refreshIds = new Set<string>();
    useStore.setState(state => {
      if (state.activeProjectId !== batch.projectId) return state;
      const local = state.data.projects.find(project => project.id === batch.projectId);
      if (!local) return state;
      const received = new Map<string, Drawing>();
      for (const drawing of response.drawings) {
        const localDrawing = local.drawings.find(item => item.id === drawing.id);
        if (localDrawing && localDrawing.rev === submittedRev.get(drawing.id)) received.set(drawing.id, drawing);
        else refreshIds.add(drawing.id);
      }
      const remoteProject = { ...local, drawings: local.drawings.map(drawing => received.get(drawing.id) || drawing) };
      const remoteTracker: ReviewTrackerData = { ...state.reviewTracker };
      for (const id of batch.drawingIds) {
        if (received.has(id)) remoteTracker[id] = response.reviewTracker[id] || {};
      }
      const merged = mergeProjectPreservingDirty(
        local,
        remoteProject,
        state._dirtyDrawingIds,
        state._deletedDrawingIds,
        state._dirtyConfKeys.size ? state._dirtyConfKeys : state._dirtyConf,
        state.reviewTracker,
        remoteTracker,
        state._dirtyTrackerDrawingIds,
        state._dirtyTracker,
        state._dirtyDrawingFields,
      );
      return {
        data: { ...state.data, projects: state.data.projects.map(project => project.id === batch.projectId ? merged.project : project) },
        reviewTracker: merged.reviewTracker,
      };
    });
    if (refreshIds.size) {
      try { await useStore.getState().refreshDrawingsPreservingDirty(batch.projectId, [...refreshIds]); } catch { /* receipt is still committed */ }
    }
    return true;
  };

  const submitSendBatch = async (batch: StoredSendBatch) => {
    setSendPhase('sending');
    let response: SendAllResponse;
    try {
      response = await withSaveTimeout(signal => pcfApi.sendAll(batch.projectId, { batchId: batch.batchId, rows: batch.rows }, signal));
      const received = new Set(response?.drawings?.map(drawing => drawing.id) || []);
      if (response?.success !== true || !Array.isArray(response.drawings) || !response.reviewTracker || batch.drawingIds.some(id => !received.has(id))) {
        throw new Error('Server returned an incomplete Send All receipt');
      }
    } catch (error: any) {
      const status = error instanceof ApiError ? error.status : typeof error?.status === 'number' ? error.status : undefined;
      const timedOut = error?.name === 'TimeoutError';
      const reason = timedOut ? 'the request timed out; confirmation is unknown' : error?.message || 'unknown error';
      // 400/404/409 are only returned before anything is committed. 403 is not: access can be revoked
      // after the batch committed, so the batch is kept and only an explicit, server-checked Discard clears it.
      if (status === 403) {
        if (useStore.getState().activeProjectId === batch.projectId) {
          setPackError('Send All was refused: ' + reason + '. The batch was kept because it may already have been sent; sign in with the original account and click Retry Send, or Discard Batch.');
        }
      } else if (status === 400 || status === 404 || status === 409) {
        rememberBatch(null, batch.projectId, batch.actorId);
        if (useStore.getState().activeProjectId === batch.projectId) {
          if (status === 409) {
            const conflicts = Array.isArray(error?.data?.conflicts) ? error.data.conflicts : [];
            const affectedIds = [...new Set<string>(conflicts.map((item: any) => typeof item?.id === 'string' ? item.id : '').filter(Boolean))];
            const labels = conflicts.slice(0, 5).map((item: any) => item?.customId || item?.id || '').filter(Boolean);
            setPackError('Send All was not applied because the ready selection changed' + (labels.length ? ' (' + labels.join(', ') + ')' : '') + ': ' + reason + '. Refreshing the affected drawings; review them and try again.');
            try { await useStore.getState().refreshDrawingsPreservingDirty(batch.projectId, affectedIds.length ? affectedIds : batch.drawingIds); } catch { /* keep the conflict notice */ }
          } else {
            setPackError('Send All was rejected: ' + reason + '. The pending batch was cleared; nothing was sent.');
          }
        }
      } else if (useStore.getState().activeProjectId === batch.projectId) {
        setPackError('Send All could not be confirmed: ' + reason + '. The batch was kept; click Retry Send to retry the same batch. Reloading this page will restore it.');
      }
      return;
    }

    await finishCommittedBatch(batch, response);
  };

  // Apply a committed receipt, remember the batch as committed and pack its archive.
  const finishCommittedBatch = async (batch: StoredSendBatch, response: SendAllResponse) => {
    const applied = await applySendAllReceipt(batch, response);
    const committed: StoredSendBatch = { ...batch, state: 'committed' };
    rememberBatch(committed, batch.projectId, batch.actorId);
    if (!applied || useStore.getState().activeProjectId !== batch.projectId) return;
    setManualSelection(null);
    setSendPhase('packing');
    try {
      await downloadBatch(committed.projectId, committed.drawingIds, committed.batchId);
    } catch (error: any) {
      if (useStore.getState().activeProjectId === committed.projectId) {
        setPackError('Statuses were sent, but the archive download failed: ' + (error?.message || 'unknown error') + '. Click Download Again to retry the archive.');
      }
    }
  };

  const retryBatchDownload = async () => {
    if (!usableSendBatch || usableSendBatch.projectId !== activeProjectId || sendBusy.current || !isEditMode || !canSend) return;
    const batch = usableSendBatch;
    if (batch.state === 'pending' && session?.mode === 'kjx' && batch.actorId !== currentActorId) return;
    sendBusy.current = true;
    setPackError(null);
    try {
      if (batch.state === 'committed') {
        setSendPhase('packing');
        try {
          await downloadBatch(batch.projectId, batch.drawingIds, batch.batchId);
        } catch (error) {
          // A pre-limit legacy batch above the cap that never got its archive cannot be packed in one ZIP
          // any more (an archive generated before the cap still replays above). Pack it in capped chunks.
          if (!(batch.legacy && batch.drawingIds.length > MAX_SEND_ALL_DRAWINGS && error instanceof ApiError && error.status === 400)) throw error;
          const chunks = legacyArchiveChunks(batch.batchId, batch.drawingIds);
          for (const chunk of chunks) await downloadBatch(batch.projectId, chunk.drawingIds, chunk.batchId);
          if (useStore.getState().activeProjectId === batch.projectId) {
            setPackError(`This batch predates the ${MAX_SEND_ALL_DRAWINGS}-drawing limit, so its archive was downloaded as ${chunks.length} ZIP files.`);
          }
        }
        return;
      }
      // Pending batches carry a frozen snapshot ({ id, rev, currentRound, approved }).
      // Replay directly without saving pending edits first (which could 409-deadlock a lost ack or bump rev).
      await submitSendBatch(batch);
    } catch (error: any) {
      if (useStore.getState().activeProjectId === batch.projectId) {
        setPackError('Send All retry failed: ' + (error?.message || 'unknown error'));
      }
    } finally {
      setSendPhase(null);
      sendBusy.current = false;
    }
  };

  // The pending batch may already be committed (a lost response). Ask the server: it either returns the
  // receipt, and the batch is finished and packed instead of being lost, or closes the batch ID for good.
  const discardPendingBatch = async () => {
    if (!pendingSendBatch || sendBusy.current || !isEditMode || !canSend) return;
    if (session?.mode === 'kjx' && pendingSendBatch.actorId !== currentActorId) return;
    const batch = pendingSendBatch;
    sendBusy.current = true;
    setPackError(null);
    setSendPhase('sending');
    try {
      let outcome: Awaited<ReturnType<typeof pcfApi.discardSendAll>>;
      try {
        outcome = await withSaveTimeout(signal => pcfApi.discardSendAll(batch.projectId, batch.batchId, signal));
      } catch (error: any) {
        const reason = error?.name === 'TimeoutError' ? 'the request timed out' : error?.message || 'unknown error';
        if (useStore.getState().activeProjectId !== batch.projectId) return;
        const force = window.confirm(
          'The server could not confirm whether this Send All batch was already applied (' + reason + ').\n' +
          'If it was applied, discarding it now loses its PCF archive download.\n' +
          'Discard the batch on this device anyway?');
        if (force) rememberBatch(null, batch.projectId, batch.actorId);
        else setPackError('Discard could not be confirmed: ' + reason + '. The batch was kept; try again when the server is reachable.');
        return;
      }
      if (!('committed' in outcome)) {
        rememberBatch(null, batch.projectId, batch.actorId);
        return;
      }
      const response = outcome.committed;
      const received = new Set(response?.drawings?.map(drawing => drawing.id) || []);
      if (response?.success !== true || !Array.isArray(response.drawings) || !response.reviewTracker || batch.drawingIds.some(id => !received.has(id))) {
        setPackError('This batch was already sent, but the server returned an incomplete receipt. The batch was kept; click Retry Send.');
        return;
      }
      if (useStore.getState().activeProjectId === batch.projectId) {
        setPackError('This batch had already been sent, so it was not discarded. Its PCF archive is being downloaded.');
      }
      await finishCommittedBatch(batch, response);
    } finally {
      setSendPhase(null);
      sendBusy.current = false;
    }
  };

  // Send All submits one explicit snapshot to the dedicated endpoint, then only packages the committed batch.
  // No optimistic local status/sign-off edits are made: the server receipt is merged with dirty edits preserved.
  const handleSendReady = async () => {
    if (!isEditMode || !canSend || sendBusy.current || !activeProjectId) return;
    if (pendingSendBatch) {
      setPackError('A previous Send All batch is awaiting retry. Click Retry Send to reuse that batch.');
      return;
    }
    const projectId = activeProjectId;
    const view: TrackerViewState = {
      filterText,
      showUrgeOnly,
      focusFilter,
      selectedIds: manualSelection === null ? null : new Set(manualSelection),
    };
    const startingState = useStore.getState();
    const startingProject = startingState.data.projects.find(project => project.id === projectId);
    const startingReady = selectedReadyFor(startingProject, startingState.reviewTracker, view);
    if (!startingReady.length) return;
    if (startingReady.length > MAX_SEND_ALL_DRAWINGS) {
      setPackError(`${startingReady.length} drawings are selected, above the ${MAX_SEND_ALL_DRAWINGS}-drawing Send All limit. Narrow the filter or uncheck drawings first. Nothing was sent.`);
      return;
    }

    sendBusy.current = true;
    setPackError(null);
    setSendPhase('saving');
    try {
      if (!await saveChangesBeforeSend(projectId)) return;

      let pcfCount: number;
      try {
        const index = await pcfApi.getIndex(projectId);
        if (useStore.getState().activeProjectId !== projectId) return;
        const stateAfterIndex = useStore.getState();
        const freshProject = stateAfterIndex.data.projects.find(project => project.id === projectId);
        const freshReady = selectedReadyFor(freshProject, stateAfterIndex.reviewTracker, view);
        if (!sameDrawingOrder(freshReady, startingReady)) {
          setPackError('Ready drawings changed while checking the PCF archive list. Nothing was sent. Review the updated selection and try again.');
          return;
        }
        const validation = validateSendAllRows(freshProject, stateAfterIndex.reviewTracker, freshReady.map(drawing => drawing.id));
        if (validation.ok === false) {
          setPackError('Could not confirm Send All: ' + validation.error + ' Nothing was sent; review the updated marks and try again.');
          return;
        }
        const stillDirty = freshReady.some(drawing => stateAfterIndex._dirtyDrawingIds.has(drawing.id) || stateAfterIndex._dirtyTrackerDrawingIds.has(drawing.id));
        const hasTrackerWrites = Object.values(stateAfterIndex.trackerWrites).some(intent => intent.projectId === projectId);
        if (stillDirty || hasTrackerWrites) {
          setPackError('Selected drawings still have an unsaved sign-off or edit. Wait for it to finish, then try Send All again. Nothing was sent.');
          return;
        }

        const rows = validation.rows;
        const pcfIds = new Set(index.map(row => row.drawing_id));
        pcfCount = rows.filter(row => pcfIds.has(row.id)).length;
        const approvedCount = rows.filter(row => row.approved).length;
        const waitingCount = rows.length - approvedCount;
        const msg =
          `Update the status of ${rows.length} Ready drawing(s) (${rows.length}/${MAX_SEND_ALL_DRAWINGS} limit):\n` +
          (approvedCount > 0 ? `• ${approvedCount} → Approved\n` : '') +
          (waitingCount > 0 ? `• ${waitingCount} → Waiting Reply\n` : '') +
          `After sending, a builder PCF archive for ${pcfCount} drawing(s) downloads automatically (${rows.length - pcfCount} without a PCF will be skipped).\n` +
          'Continue?';
        if (!window.confirm(msg)) return;

        const confirmedState = useStore.getState();
        if (confirmedState.activeProjectId !== projectId) return;
        const confirmedProject = confirmedState.data.projects.find(project => project.id === projectId);
        const confirmedReady = selectedReadyFor(confirmedProject, confirmedState.reviewTracker, view);
        const confirmedValidation = validateSendAllRows(confirmedProject, confirmedState.reviewTracker, confirmedReady.map(drawing => drawing.id));
        const confirmedRows = confirmedValidation.ok ? confirmedValidation.rows : null;
        const confirmedWrites = Object.values(confirmedState.trackerWrites).some(intent => intent.projectId === projectId);
        const confirmedDirty = confirmedReady.some(drawing => confirmedState._dirtyDrawingIds.has(drawing.id) || confirmedState._dirtyTrackerDrawingIds.has(drawing.id));
        if (
          !sameDrawingOrder(confirmedReady, freshReady)
          || confirmedRows === null
          || !sameSendAllRows(confirmedRows, rows)
          || confirmedWrites
          || confirmedDirty
        ) {
          setPackError('Ready drawings, versions, rounds, assignees, sign-offs, or APR changed after confirmation. Nothing was sent; review the updated selection and try again.');
          return;
        }

        const batch: StoredSendBatch = {
          version: 2,
          projectId,
          drawingIds: rows.map(row => row.id),
          batchId: createClientUuid(),
          rows,
          state: 'pending',
          ...(currentActorId ? { actorId: currentActorId } : {}),
        };
        rememberBatch(batch, projectId);
        await submitSendBatch(batch);
      } catch (error: any) {
        if (useStore.getState().activeProjectId === projectId) {
          setPackError('Could not read the PCF archive list. Nothing was sent. Please try again: ' + (error?.message || 'unknown error'));
        }
      }
    } catch (error: any) {
      if (useStore.getState().activeProjectId === projectId) {
        setPackError('Could not prepare the Send All batch. Nothing was sent: ' + (error?.message || 'unknown error'));
      }
    } finally {
      setSendPhase(null);
      sendBusy.current = false;
    }
  };

  const toggleApproved = (drawingId: string) => {
    if (!isEditMode) return;
    const key = JSON.stringify([activeProjectId, drawingId, '__approved__']);
    if (trackerWrites[key]) void retryTrackerWrite(key);
    else toggleAssigneeDone(drawingId, '__approved__');
  };

  if (!currentProject) {
    return (
      <div className="paTrackerNoProject">
        <EmptyState
          title="No Project Selected"
          description="Choose a project from the vessel selector to inspect reviewing sign-offs."
          icon={<ClipboardCheck size={22} />}
        />
      </div>
    );
  }

  const gridClass = isSingleColumn ? 'paTrackerGrid paTrackerGrid--single' : 'paTrackerGrid paTrackerGrid--two';
  const filteredDrawings = [...readyDrawings, ...pendingDrawings];
  const totalVisible = filteredDrawings.length;

  // 单行图纸渲染
  const renderDrawingRow = (drawing: Drawing, isReady: boolean = false) => {
    const trackerEntry = reviewTracker[drawing.id] || {};
    const assignees = drawing.assignees || [];
    const doneCount = assignees.filter(a => trackerEntry[a]?.done).length;
    const allDone = assignees.length > 0 && doneCount === assignees.length;
    const isApproved = isApprovedMark(drawing.id);
    const deadlineDays = reviewDeadlineDays(drawing.reviewDeadline);
    const isOverdue = (deadlineDays ?? 0) < 0;
    const approveKey = JSON.stringify([activeProjectId, drawing.id, '__approved__']);
    const approveIntent = trackerWrites[approveKey];

    const deadlineBadgeClass =
      deadlineDays !== null && deadlineDays < 0
        ? 'statusBadge statusBadge--danger'
        : deadlineDays !== null && deadlineDays <= 3
          ? 'statusBadge statusBadge--warn'
          : 'statusBadge statusBadge--neutral';

    return (
      <article
        key={drawing.id}
        className={`nbCard paTrackerRowCard${isOverdue ? ' isOverdue' : allDone ? ' isReady' : ''}`}
      >
        {/* 图纸号 + discipline + 标题 + 截止日期 */}
        <div className="paTrackerCardMain">
          {isReady && isEditMode && canSend && (
            <input
              type="checkbox"
              className="nbCheckbox paTrackerSelect"
              checked={manualSelection === null || manualSelection.has(drawing.id)}
              onChange={() => toggleReadySelection(drawing.id)}
              disabled={isSending}
              aria-label={`Include ${drawing.customId || drawing.id} in Send All`}
              title="Include this drawing in Send All"
            />
          )}
          <div className="paTrackerIdWrap">
            <span className="paTrackerCustomId">{drawing.customId}</span>
            {drawing.discipline && <span className="nbTag nbTag--muted paTrackerDisc">{drawing.discipline}</span>}
          </div>

          {import.meta.env.MODE === 'hub' ? (
            <a
              href={'/pcf/' + encodeURIComponent(currentProject.id) + '/' + encodeURIComponent(drawing.id)}
              target="_blank"
              rel="noopener noreferrer"
              className="paTrackerTitle"
              title={`Open PCF: ${drawing.title || drawing.drawingNo}`}
              onClick={async e => {
                if (!apiClient.hasToken()) return;
                e.preventDefault();
                const href = e.currentTarget.href;
                const tab = window.open('about:blank', '_blank');
                try {
                  await pcfApi.ensureSession(currentProject.id, drawing.id);
                  if (tab) {
                    tab.opener = null;
                    tab.location.href = href;
                  } else {
                    window.location.href = href;
                  }
                } catch (error) {
                  tab?.close();
                  alert(String(error));
                }
              }}
            >
              {drawing.title || drawing.drawingNo}
            </a>
          ) : (
            <span className="paTrackerTitle" title={drawing.title}>
              {drawing.title}
            </span>
          )}

          {deadlineDays !== null ? (
            <span
              className={deadlineBadgeClass}
              title={`Deadline ${reviewDeadlineDateKey(drawing.reviewDeadline)}`}
            >
              {deadlineDays}d
            </span>
          ) : (
            <span className="statusBadge statusBadge--neutral paTrackerDeadlineEmpty">--</span>
          )}
        </div>

        {/* Assignee sign-off chips + 进度 + APR */}
        <div className="paTrackerCardControls">
          <div className="paTrackerAssignees">
            {assignees.length === 0 ? (
              <span className="paTrackerNoAssignees">No Assignees</span>
            ) : (
              assignees.map(assignee => {
                const isDone = trackerEntry[assignee]?.done;
                const writeKey = JSON.stringify([activeProjectId, drawing.id, assignee]);
                const intent = trackerWrites[writeKey];
                const chipClass = `paTrackerSignChip${isDone ? ' isDone' : isOverdue ? ' isOverdue' : ''}${
                  intent && intent.phase !== 'saving' ? ' isError' : ''
                }`;
                return (
                  <button
                    type="button"
                    key={assignee}
                    onClick={() => (intent ? void retryTrackerWrite(writeKey) : toggleAssigneeDone(drawing.id, assignee))}
                    disabled={!canMark(assignee) || isSending || intent?.phase === 'saving'}
                    className={chipClass}
                    title={
                      intent?.reason ||
                      (!canMark(assignee)
                        ? 'Only this reviewer or a project manager can change this mark'
                        : isDone
                          ? `${assigneeName(assignee)}: Done (click to undo)`
                          : `${assigneeName(assignee)}: Click to mark done`)
                    }
                  >
                    {isDone ? <CheckCircle2 size={13} aria-hidden="true" /> : <Circle size={13} aria-hidden="true" />}
                    <span>
                      {assigneeName(assignee)}
                      {intent?.phase === 'saving' ? ' · In progress…' : intent ? ' · Failed — Retry' : ''}
                    </span>
                  </button>
                );
              })
            )}
          </div>

          <span className={`statusBadge ${allDone ? 'statusBadge--success' : 'statusBadge--neutral'}`}>
            {allDone ? 'Ready' : `${doneCount}/${assignees.length}`}
          </span>

          {isReady && canTracker && (
            <button
              type="button"
              onClick={() => toggleApproved(drawing.id)}
              disabled={!isEditMode || isSending || approveIntent?.phase === 'saving'}
              className={`paTrackerAprBtn${isApproved ? ' isApproved' : ''}`}
              title={isApproved ? 'Marked Approved (click to undo)' : 'Mark as Approved (applied on Send All)'}
            >
              <Award size={12} aria-hidden="true" />
              <span>
                APR
                {approveIntent?.phase === 'saving'
                  ? ' · In progress…'
                  : approveIntent
                    ? ' · Failed — Retry'
                    : ''}
              </span>
            </button>
          )}
        </div>
      </article>
    );
  };

  return (
    <div className="paTrackerRoot">
      {/* Editorial Hero & Tools */}
      <header className="hero paTrackerHero">
        <div className="heroMain">
          <p className="eyebrow">Review Console</p>
          <h2>
            Review <em>Tracker</em>
          </h2>
          <p className="heroProject">{currentProject.conf?.displayName || currentProject.name}</p>
        </div>

        <div className="paTrackerHeroActions">
          {activeProjectId && (
            <ShipyardPanel
              projectId={activeProjectId}
              canDownload={session?.mode === 'kjx' ? can('builder.export') : isEditMode}
              buttonClassName="nbButton"
            />
          )}
          {usableSendBatch && isEditMode && canSend && (
            <>
              <button
                type="button"
                onClick={retryBatchDownload}
                disabled={isSending}
                className="nbButton paTrackerBtnWarn"
                title={packError || (usableSendBatch.state === 'pending' ? 'Retry the same failed Send All batch using its original batch ID' : 'Regenerate and download this Send All PCF archive')}
              >
                <Download size={14} aria-hidden="true" />
                {sendPhase === 'packing' ? 'Packing...' : isSending ? 'Sending...' : usableSendBatch.state === 'pending' ? 'Retry Send' : 'Download Again'}
              </button>
              {pendingSendBatch && (
                <button
                  type="button"
                  onClick={() => void discardPendingBatch()}
                  disabled={isSending}
                  className="nbButton"
                  title="Ask the server to cancel this pending Send All batch (an already-sent batch is downloaded instead) so you can prepare a new one"
                >
                  Discard Batch
                </button>
              )}
            </>
          )}
          <button
            type="button"
            onClick={handleRefresh}
            disabled={isSending}
            className="nbButton"
            title="Refresh tracker data from the server"
          >
            <RefreshCw size={14} aria-hidden="true" />
            Refresh
          </button>
          {session?.mode !== 'kjx' && (
            <button
              type="button"
              onClick={() => (isEditMode ? void (onLogoutAdmin ? onLogoutAdmin() : logoutAdmin()) : setShowAdminLogin(true))}
              disabled={isSending}
              title={isEditMode ? 'Sign out of the administrator session' : ADMIN_REQUIRED}
              aria-pressed={isEditMode}
              data-admin-session={isEditMode ? 'admin' : 'reviewer'}
              className={`nbButton ${isEditMode ? 'paTrackerBtnAdmin' : 'nbButton--primary'}`}
            >
              {isEditMode ? <Unlock size={14} aria-hidden="true" /> : <Lock size={14} aria-hidden="true" />}
              {isEditMode ? 'Administrator' : 'Admin Sign-in'}
            </button>
          )}
        </div>
      </header>

      {packError && (
        <div role="alert" className="alert warning paTrackerAlert">
          <span>{packError}</span>
          <button type="button" onClick={() => setPackError(null)} className="nbLinkButton">
            Dismiss
          </button>
        </div>
      )}

      {/* KPI Cards (Single Source of Status / Urge Filtering) */}
      <WorkbenchCardGrid label="Review tracker metrics">
        <WorkbenchCard
          title="Total Reviewing"
          value={stats.totalDrawings}
          tone="accent"
          index={0}
          active={!showUrgeOnly && focusFilter === 'all'}
          onClick={() => {
            if (isSending) return;
            setShowUrgeOnly(false);
            setFocusFilter('all');
          }}
          hint="Show all drawings in Reviewing"
        >
          <span className="paTrackerCardSub">Reset urge &amp; focus filter</span>
        </WorkbenchCard>

        <WorkbenchCard
          title="Ready to Send"
          value={stats.allDoneCount}
          tone="success"
          index={1}
          active={!showUrgeOnly && focusFilter === 'ready'}
          onClick={() => {
            if (isSending) return;
            setShowUrgeOnly(false);
            setFocusFilter(prev => (prev === 'ready' ? 'all' : 'ready'));
          }}
          hint="Filter to drawings with all reviewers signed off"
        >
          <span className="paTrackerCardSub">All sign-offs complete</span>
        </WorkbenchCard>

        <WorkbenchCard
          title="Pending Sign-Off"
          value={stats.pendingCount}
          tone="warn"
          index={2}
          active={!showUrgeOnly && focusFilter === 'pending'}
          onClick={() => {
            if (isSending) return;
            setShowUrgeOnly(false);
            setFocusFilter(prev => (prev === 'pending' ? 'all' : 'pending'));
          }}
          hint="Filter to drawings awaiting reviewer sign-off"
        >
          <span className="paTrackerCardSub">Awaiting reviewer checks</span>
        </WorkbenchCard>

        <WorkbenchCard
          title="Overdue · Urge"
          value={stats.overdueCount}
          tone="danger"
          index={3}
          active={showUrgeOnly}
          onClick={() => {
            if (isSending) return;
            setFocusFilter('all');
            setShowUrgeOnly(prev => !prev);
          }}
          hint="Show only overdue drawings that need urging"
        >
          <span className="paTrackerCardSub">{showUrgeOnly ? 'Urge filter active' : 'Click to toggle urge'}</span>
        </WorkbenchCard>

        <WorkbenchCard
          title="Marked Approved"
          value={stats.approvedCount}
          tone="orange"
          index={4}
          active={!showUrgeOnly && focusFilter === 'approved'}
          onClick={() => {
            if (isSending) return;
            setShowUrgeOnly(false);
            setFocusFilter(prev => (prev === 'approved' ? 'all' : 'approved'));
          }}
          hint="Filter to ready drawings marked APR"
        >
          <span className="paTrackerCardSub">APR applied on Send All</span>
        </WorkbenchCard>
      </WorkbenchCardGrid>

      {/* Boolean Search & Layout / Export Controls */}
      <section className="nbCard paTrackerToolbar" aria-label="Tracker search and layout controls">
        <div className="paTrackerToolbarRow">
          <div className="paTrackerSearchWrap">
            <Search size={14} className="paTrackerSearchIcon" aria-hidden="true" />
            <input
              type="text"
              value={filterText}
              onChange={e => setFilterText(e.target.value)}
              placeholder="Filter by drawing no., title, discipline, assignee..."
              aria-label="Filter reviewing drawings"
              className="paTrackerSearchInput"
              disabled={isSending}
            />
            {filterText && (
              <button
                type="button"
                onClick={() => setFilterText('')}
                disabled={isSending}
                className="paTrackerSearchClear"
                aria-label="Clear filter"
              >
                <X size={13} aria-hidden="true" />
              </button>
            )}
          </div>

          <div className="paTrackerToolbarActions">
            <button
              type="button"
              onClick={() => setIsSingleColumn(prev => !prev)}
              disabled={isSending}
              className={`nbButton${isSingleColumn ? ' nbButton--primary' : ''}`}
              aria-pressed={isSingleColumn}
              title={isSingleColumn ? 'Switch to two-column layout' : 'Switch to single-column layout'}
            >
              {isSingleColumn ? <Columns2 size={14} aria-hidden="true" /> : <Rows3 size={14} aria-hidden="true" />}
              {isSingleColumn ? 'To 2 Columns' : 'To 1 Column'}
            </button>
            <button
              type="button"
              onClick={handleExportExcel}
              disabled={isSending}
              className="nbButton paTrackerBtnExport"
              title="Export the current filtered result as CSV (opens directly in Excel)"
            >
              <FileSpreadsheet size={14} aria-hidden="true" />
              Export CSV
            </button>
          </div>
        </div>

        <div className="paTrackerSyntaxRow">
          <div className="paTrackerSyntaxHints">
            <span>Syntax:</span>
            <code>a+b</code>
            <span>match all (AND)</span>
            <span className="paTrackerSep">·</span>
            <code>a/b</code>
            <span>match any (OR)</span>
            <span className="paTrackerSep">·</span>
            <span>AND binds first, e.g.</span>
            <code>tom+shell</code>
          </div>
          <span className="paTrackerCountMeta">
            Showing {totalVisible} of {reviewingDrawings.length}
          </span>
        </div>
      </section>

      {/* Drawing Groups */}
      {filteredDrawings.length === 0 ? (
        <div className="nbCard paTrackerEmptyCard">
          <EmptyState
            title="No drawings found"
            description={
              filterText
                ? 'Try adjusting the boolean filter query.'
                : 'Drawings appear here automatically once they enter Reviewing.'
            }
            icon={<ClipboardCheck size={22} />}
            actionLabel={filterText ? 'Clear Search' : undefined}
            onAction={filterText ? () => setFilterText('') : undefined}
          />
        </div>
      ) : totalVisible === 0 ? (
        <div className="nbCard paTrackerEmptyCard">
          <EmptyState
            title="No drawings match this view"
            description={showUrgeOnly ? 'No overdue drawings are currently in Reviewing.' : 'No drawings match the active KPI card filter.'}
            icon={<ClipboardCheck size={22} />}
            actionLabel="Reset Filter"
            onAction={() => {
              setShowUrgeOnly(false);
              setFocusFilter('all');
            }}
          />
        </div>
      ) : (
        <div className="paTrackerSections">
          {/* Ready 图纸模块 */}
          {readyDrawings.length > 0 && (
            <section className="paTrackerGroup" aria-label="Ready drawings">
              <div className="paTrackerGroupHead">
                <div className="paTrackerGroupLeft">
                  <button
                    type="button"
                    onClick={() => setShowReady(!showReady)}
                    className="paTrackerGroupToggle paTrackerGroupToggle--ready"
                    aria-expanded={showReady}
                  >
                    {showReady ? <ChevronDown size={14} aria-hidden="true" /> : <ChevronRight size={14} aria-hidden="true" />}
                    <span>Ready Drawings</span>
                    <span className="paTrackerGroupCount">{readyDrawings.length}</span>
                  </button>

                  {isEditMode && canSend && (
                    <>
                      <button
                        type="button"
                        onClick={handleSendReady}
                        disabled={isSending || Boolean(pendingSendBatch) || selectedReadyCount === 0 || sendLimitExceeded}
                        className="nbButton paTrackerSendAllBtn"
                        title={sendLimitExceeded ? `Send All is limited to ${MAX_SEND_ALL_DRAWINGS} drawings per batch` : pendingSendBatch ? 'Retry the pending Send All batch first' : 'Set the selected Ready drawings to Waiting Reply (or Approved if marked APR)'}
                      >
                        <Send size={13} className={isSending ? 'paTrackerPulse' : undefined} aria-hidden="true" />
                        {sendPhase === 'saving' ? 'Saving...' : sendPhase === 'sending' ? 'Sending...' : 'Send All'}
                      </button>
                      <span className="paTrackerSendLimit" aria-label={`${selectedReadyCount} of ${MAX_SEND_ALL_DRAWINGS} selected; maximum ${MAX_SEND_ALL_DRAWINGS}`}>
                        {selectedReadyCount} / {MAX_SEND_ALL_DRAWINGS} selected
                      </span>
                      {sendLimitExceeded && (
                        <span role="alert" className="paTrackerSendLimitWarning">
                          Limit is {MAX_SEND_ALL_DRAWINGS} drawings per batch. Narrow the filter or uncheck drawings to select at most {MAX_SEND_ALL_DRAWINGS}; batches are never split automatically.
                        </span>
                      )}
                    </>
                  )}
                </div>
              </div>

              {showReady && <div className={gridClass}>{readyDrawings.map(d => renderDrawingRow(d, true))}</div>}
            </section>
          )}

          {/* 待审图纸 */}
          {pendingDrawings.length > 0 && (
            <section className="paTrackerGroup" aria-label="In progress drawings">
              {readyDrawings.length > 0 && (
                <div className="paTrackerGroupHead">
                  <div className="paTrackerGroupBadge">
                    <Clock size={13} aria-hidden="true" />
                    <span>In Progress</span>
                    <span className="paTrackerGroupCount">{pendingDrawings.length}</span>
                  </div>
                </div>
              )}
              <div className={gridClass}>{pendingDrawings.map(d => renderDrawingRow(d, false))}</div>
            </section>
          )}
        </div>
      )}

      {session?.mode !== 'kjx' && <AdminLoginDialog open={showAdminLogin} onClose={() => setShowAdminLogin(false)} />}
    </div>
  );
};
