import { apiClient } from '../services/api/apiClient';
import { pcfApi } from '../services/api/pcfApi';

import React, { useEffect, useMemo, useRef, useState } from 'react';
import { useStore } from '../store';
import type { SentDrawingExpectation } from '../store';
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
import { differenceInCalendarDays, format, isAfter } from 'date-fns';
import type { Drawing } from '../types';
import { AdminLoginDialog } from './AdminLoginDialog';
import { buildReviewTrackerCsv } from '../lib/tracker-csv';
import { ShipyardPanel } from './ShipyardPanel';
import { WorkbenchCard, WorkbenchCardGrid } from './nbins/WorkbenchCard';
import { EmptyState } from './nbins/EmptyState';
import { useToast } from './nbins/Toast';

const ADMIN_REQUIRED = 'Administrator permission required';

const REVIEW_TRACKER_LAYOUT_STORAGE_KEY = 'review-tracker-layout-single-column';

type FocusFilter = 'all' | 'ready' | 'pending' | 'approved';

type SendBatch = { projectId: string; drawingIds: string[]; batchId: string; needsSave?: boolean; expected?: SentDrawingExpectation[] };
const sendBatchKey = (projectId: string) => 'pahub.lastSendBatch.' + projectId;
function readSendBatch(projectId: string | null | undefined): SendBatch | null {
  if (!projectId) return null;
  try {
    const batch = JSON.parse(localStorage.getItem(sendBatchKey(projectId)) || 'null');
    return batch && batch.projectId === projectId && batch.batchId && Array.isArray(batch.drawingIds) ? batch : null;
  } catch { return null; }
}
function writeSendBatch(batch: SendBatch) {
  try {
    if (batch.batchId) localStorage.setItem(sendBatchKey(batch.projectId), JSON.stringify(batch));
    else localStorage.removeItem(sendBatchKey(batch.projectId));
  } catch { /* storage full or blocked: the batch still lives for this page */ }
}

// 单个关键词对图纸各字段做子串匹配
const matchTerm = (drawing: Drawing, term: string): boolean => {
  const t = term.trim().toLowerCase();
  if (!t) return true;
  return (
    drawing.customId.toLowerCase().includes(t) ||
    drawing.title.toLowerCase().includes(t) ||
    (!!drawing.discipline && drawing.discipline.toLowerCase().includes(t)) ||
    drawing.assignees.some(a => a.toLowerCase().includes(t))
  );
};

// 布尔筛选语法：'+' 为与(AND)，'/' 为或(OR)，AND 优先级高于 OR。
// 例：owner+shell = 同时匹配；owner/shell = 匹配任一；a+b/c = (a 且 b) 或 c
const matchFilter = (drawing: Drawing, filterText: string): boolean => {
  const raw = filterText.trim();
  if (!raw) return true;
  const orGroups = raw.split('/').map(g => g.trim()).filter(Boolean);
  if (orGroups.length === 0) return true;
  return orGroups.some(group => {
    const andTerms = group.split('+').map(t => t.trim()).filter(Boolean);
    if (andTerms.length === 0) return true;
    return andTerms.every(term => matchTerm(drawing, term));
  });
};

export const ReviewTracker: React.FC = () => {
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
    clearTrackerForDrawings,
    verifySentDrawings,
    saveProject,
    updateDrawing,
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
    session?.mode === 'kjx' ? currentProject?.conf.reviewers.find(r => r.id === id)?.name || id : id;

  const [filterText, setFilterText] = useState('');
  const [showReady, setShowReady] = useState(true);
  const [showUrgeOnly, setShowUrgeOnly] = useState(false);
  const [focusFilter, setFocusFilter] = useState<FocusFilter>('all');
  const [sendPhase, setSendPhase] = useState<'saving' | 'verifying' | 'packing' | null>(null);
  // Kept per project in localStorage, so a batch whose save failed can still be finished after a tab switch or reload.
  const [lastSendBatch, setLastSendBatchState] = useState<SendBatch | null>(() => readSendBatch(activeProjectId));
  const setLastSendBatch = (batch: SendBatch | null) => {
    setLastSendBatchState(batch);
    if (batch) writeSendBatch(batch); else if (activeProjectId) writeSendBatch({ projectId: activeProjectId, drawingIds: [], batchId: '' });
  };
  useEffect(() => { setLastSendBatchState(readSendBatch(activeProjectId)); }, [activeProjectId]);
  const sendBusy = useRef(false);
  const [packError, setPackError] = useState<string | null>(null);
  const isSending = sendPhase !== null;
  const [isSingleColumn, setIsSingleColumn] = useState(() => {
    if (typeof window === 'undefined') return false;
    return window.localStorage.getItem(REVIEW_TRACKER_LAYOUT_STORAGE_KEY) === 'true';
  });

  const getDeadlineDays = (deadline?: string) =>
    deadline ? differenceInCalendarDays(new Date(deadline), new Date()) : null;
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

  // 筛选后的图纸（支持布尔语法：+ 与、/ 或）
  const filteredDrawings = useMemo(() => {
    if (!filterText.trim()) return reviewingDrawings;
    return reviewingDrawings.filter(d => matchFilter(d, filterText));
  }, [reviewingDrawings, filterText]);

  // 按 ready / not ready 分组
  const { readyDrawings, pendingDrawings } = useMemo(() => {
    const ready: typeof filteredDrawings = [];
    const pending: typeof filteredDrawings = [];
    filteredDrawings.forEach(d => {
      const trackerEntry = reviewTracker[d.id] || {};
      const assignees = d.assignees || [];
      const allDone = assignees.length > 0 && assignees.every(a => trackerEntry[a]?.done);
      const isOverdue = d.reviewDeadline && isAfter(new Date(), new Date(d.reviewDeadline));

      if (showUrgeOnly) {
        // 催促模式：只显示超期图纸
        if (isOverdue) {
          if (allDone) ready.push(d);
          else pending.push(d);
        }
        return;
      }

      if (focusFilter === 'ready') {
        if (allDone) ready.push(d);
        return;
      }
      if (focusFilter === 'pending') {
        if (!allDone) pending.push(d);
        return;
      }
      if (focusFilter === 'approved') {
        if (allDone && isApprovedMark(d.id)) ready.push(d);
        return;
      }

      if (allDone) ready.push(d);
      else pending.push(d);
    });

    // 对 ready 图纸按变成 ready 的时间排序（最后一个 assignee 完成的时间）
    ready.sort((a, b) => {
      const getReadyTime = (d: typeof a) => {
        const trackerEntry = reviewTracker[d.id] || {};
        const assignees = d.assignees || [];
        if (assignees.length === 0) return new Date(0).getTime();

        // 找到所有 assignee 完成时间中最晚的一个（即变成 ready 的时间）
        const doneTimes = assignees
          .map(assignee => trackerEntry[assignee]?.doneAt)
          .filter(Boolean)
          .map(dateStr => new Date(dateStr as string).getTime());

        if (doneTimes.length === 0) return new Date(0).getTime();
        return Math.max(...doneTimes);
      };

      return getReadyTime(b) - getReadyTime(a);
    });

    return { readyDrawings: ready, pendingDrawings: pending };
  }, [filteredDrawings, reviewTracker, showUrgeOnly, focusFilter]);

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
      if (d.reviewDeadline && isAfter(now, new Date(d.reviewDeadline))) {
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

  const retryBatchDownload = async () => {
    if (!lastSendBatch || lastSendBatch.projectId !== activeProjectId || sendBusy.current) return;
    sendBusy.current = true;
    setPackError(null);
    try {
      if (lastSendBatch.needsSave) {
        if (!await saveAndVerifySend(lastSendBatch.projectId, lastSendBatch.expected || [])) return;
        setLastSendBatch({ projectId: lastSendBatch.projectId, drawingIds: lastSendBatch.drawingIds, batchId: lastSendBatch.batchId });
      }
      setSendPhase('packing');
      await downloadBatch(lastSendBatch.projectId, lastSendBatch.drawingIds, lastSendBatch.batchId);
    } catch (error: any) {
      setPackError('Statuses were sent, but the archive download failed: ' + (error?.message || 'unknown error'));
    } finally {
      setSendPhase(null);
      sendBusy.current = false;
    }
  };

  // 一键发送 Ready 图纸：本地更新状态 + 清空 check 后立即整体保存，再回读服务器确认落库。
  // 打包是保存完成后的独立动作，失败不回滚 Send All 状态。
  const handleSendReady = async () => {
    if (!isEditMode || sendBusy.current || !activeProjectId) return;
    const count = readyDrawings.length;
    if (count === 0) return;

    // 发送前先固化每张图纸的目标状态，保存后用它回读比对
    const expected: SentDrawingExpectation[] = readyDrawings.map(d => ({
      id: d.id,
      customId: d.customId,
      status: isApprovedMark(d.id) ? 'Approved' : 'Waiting Reply',
    }));
    const approvedCount = expected.filter(e => e.status === 'Approved').length;
    const waitingCount = count - approvedCount;
    // 仅在本次 Send All 点击时读取打包数量，不缓存认可状态或改变原轮询。
    sendBusy.current = true;
    let pcfCount: number;
    try {
      const index = await pcfApi.getIndex(activeProjectId);
      const pcfIds = new Set(index.map(row => row.drawing_id));
      pcfCount = expected.filter(d => pcfIds.has(d.id)).length;
    } catch (error: any) {
      sendBusy.current = false;
      alert('Could not read the PCF archive count. Please try again: ' + (error?.message || 'unknown error'));
      return;
    }

    const msg =
      `Update the status of ${count} Ready drawing(s):\n` +
      (approvedCount > 0 ? `• ${approvedCount} → Approved\n` : '') +
      (waitingCount > 0 ? `• ${waitingCount} → Waiting Reply\n` : '') +
      `After sending, a builder PCF archive for ${pcfCount} drawing(s) downloads automatically (${count - pcfCount} without a PCF will be skipped).\n` +
      `Continue?`;

    if (!window.confirm(msg)) {
      sendBusy.current = false;
      return;
    }

    const sendIds = expected.map(e => e.id);
    sendBusy.current = true;
    const batch = { projectId: activeProjectId, drawingIds: sendIds, batchId: crypto.randomUUID() };
    setPackError(null);
    setSendPhase('saving');
    try {
      expected.forEach(e => updateDrawing(e.id, { status: e.status }));
      // 清空所有 assignee 的 done 状态与 approved 标记（本地，随下面的保存一起推送）
      clearTrackerForDrawings(expected.map(e => e.id));

      // Remember the batch before saving, so a failed save still leaves a way to finish it.
      setLastSendBatch({ ...batch, expected, needsSave: true });
      const ok = await saveAndVerifySend(activeProjectId, expected);
      if (!ok) return;
      setLastSendBatch(batch);
      setSendPhase('packing');
      try {
        await downloadBatch(batch.projectId, batch.drawingIds, batch.batchId);
      } catch (error: any) {
        setPackError('Statuses were sent, but the archive download failed: ' + (error?.message || 'unknown error'));
      }
    } finally {
      setSendPhase(null);
      sendBusy.current = false;
    }
  };

  // Saves the Send All statuses and reads them back. A save already running for other edits is joined first,
  // then saved again so the new statuses are always in a request of their own.
  const saveAndVerifySend = async (projectId: string, expected: SentDrawingExpectation[]): Promise<boolean> => {
    setSendPhase('saving');
    await saveProject(projectId, { manual: true });
    const saved = await saveProject(projectId, { manual: true });
    if (!saved) {
      setPackError('Saving the Send All statuses failed. Nothing was sent to the shipyard yet. Click Finish Send to try again.');
      return false;
    }
    {
      setSendPhase('verifying');
      const result = await verifySentDrawings(projectId, expected);
      if (!result.ok) {
        const parts = [
          result.error ? `Could not read back to verify: ${result.error}` : '',
          result.mismatchedDrawings.length > 0 ? `Status not updated: ${result.mismatchedDrawings.join(', ')}` : '',
          result.mismatchedTracker.length > 0 ? `Checks not cleared: ${result.mismatchedTracker.join(', ')}` : '',
        ]
          .filter(Boolean)
          .join('\n');
        setPackError(`Saved, but the server write check failed: ${parts.replace(/\n/g, '; ')}. Click Finish Send to save and check again.`);
        return false;
      }
    }
    return true;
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
  const totalVisible = readyDrawings.length + pendingDrawings.length;

  // 单行图纸渲染
  const renderDrawingRow = (drawing: Drawing, isReady: boolean = false) => {
    const trackerEntry = reviewTracker[drawing.id] || {};
    const assignees = drawing.assignees || [];
    const doneCount = assignees.filter(a => trackerEntry[a]?.done).length;
    const allDone = assignees.length > 0 && doneCount === assignees.length;
    const isApproved = isApprovedMark(drawing.id);
    const isOverdue = Boolean(drawing.reviewDeadline && isAfter(new Date(), new Date(drawing.reviewDeadline)));
    const deadlineDays = getDeadlineDays(drawing.reviewDeadline);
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

          {drawing.reviewDeadline ? (
            <span
              className={deadlineBadgeClass}
              title={`Deadline ${format(new Date(drawing.reviewDeadline), 'yyyy-MM-dd')}`}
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
          {lastSendBatch?.projectId === activeProjectId && lastSendBatch.batchId && (
            <button
              type="button"
              onClick={retryBatchDownload}
              disabled={isSending}
              className="nbButton paTrackerBtnWarn"
              title={packError || (lastSendBatch.needsSave ? 'Save the Send All statuses, check them, then download the archive' : 'Regenerate and download this Send All PCF archive')}
            >
              <Download size={14} aria-hidden="true" />
              {sendPhase === 'packing' ? 'Packing...' : sendPhase ? 'Saving...' : lastSendBatch.needsSave ? 'Finish Send' : 'Download Again'}
            </button>
          )}
          <button
            type="button"
            onClick={handleRefresh}
            className="nbButton"
            title="Refresh tracker data from the server"
          >
            <RefreshCw size={14} aria-hidden="true" />
            Refresh
          </button>
          {session?.mode !== 'kjx' && (
            <button
              type="button"
              onClick={() => (isEditMode ? void logoutAdmin() : setShowAdminLogin(true))}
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
            />
            {filterText && (
              <button
                type="button"
                onClick={() => setFilterText('')}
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
                    <button
                      type="button"
                      onClick={handleSendReady}
                      disabled={isSending}
                      className="nbButton paTrackerSendAllBtn"
                      title="Set Ready drawings to Waiting Reply (or Approved if marked APR) and save to the server immediately"
                    >
                      <Send size={13} className={isSending ? 'paTrackerPulse' : undefined} aria-hidden="true" />
                      {sendPhase === 'saving' ? 'Sending...' : sendPhase === 'verifying' ? 'Verifying...' : 'Send All'}
                    </button>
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
