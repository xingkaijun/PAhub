import React, { useCallback, useEffect, useMemo, useState } from 'react';
import {
  Check,
  Clock,
  DownloadCloud,
  FileUp,
  FilterX,
  Layers,
  Printer,
  RefreshCw,
  Search,
  Send,
  Terminal,
  Trash2,
  X,
} from 'lucide-react';
import { differenceInCalendarDays, differenceInDays, format } from 'date-fns';
import pgLogo from './assets/pg-logo.jpg';
import { EmptyState } from './components/EmptyState';
import { Pagination } from './components/Pagination';
import { useToast } from './components/Toast';
import { WorkbenchCard, WorkbenchCardGrid } from './components/WorkbenchCard';
import { CountUp } from './components/motion';
import { DrawingDetailDrawer } from './DrawingDetailDrawer';
import {
  BulkLoadDialog,
  DeleteConfirmDialog,
  ImportRepliesDialog,
  TeamSetupDialog,
} from './InventoryDialogs';
import { InventoryTopBar } from './InventoryTopBar';
import {
  BUILDER_REPLY_CANDIDATES,
  DISCIPLINES,
  INITIAL_PROJECTS,
  REVIEWERS,
  type DemoDrawing,
  type DemoProject,
  type DrawingStatus,
} from './mockData';

const STATUS_BADGE_MAP: Record<DrawingStatus, string> = {
  Pending: 'statusBadge--neutral',
  Reviewing: 'statusBadge--warn',
  'Waiting Reply': 'statusBadge--info',
  Approved: 'statusBadge--success',
};

const QUICK_COMMANDS = [
  { cmd: '@001 #urgent Recheck frame 45 detail', hint: 'Log Remark' },
  { cmd: '@R 011,017', hint: 'Batch Status' },
  { cmd: '@021 c:8/2', hint: 'Comments (Manual)' },
  { cmd: 'show:piping', hint: 'Filter Query' },
] as const;

function getLastStatusDate(drawing: DemoDrawing): Date | null {
  const changes = drawing.statusHistory.filter((h) => h.content.includes('Status:'));
  if (changes.length === 0) return null;
  return new Date(changes[changes.length - 1].createdAt);
}

function getDeadlineDays(drawing: DemoDrawing): number | null {
  if (!drawing.reviewDeadline) return null;
  return differenceInCalendarDays(new Date(drawing.reviewDeadline), new Date());
}

function getWaitDays(drawing: DemoDrawing): number | null {
  if (drawing.status === 'Approved') return null;
  const last = getLastStatusDate(drawing);
  if (!last) return null;
  return differenceInCalendarDays(new Date(), last);
}

function isDrawingReady(drawing: DemoDrawing): boolean {
  if (drawing.status !== 'Reviewing' || drawing.assignees.length === 0) return false;
  return drawing.assignees.every((person) => Boolean(drawing.trackerDoneBy?.[person]));
}

function getRemarkIndicatorTone(drawing: DemoDrawing): 'urgent' | 'hold' | 'tag' | 'note' | null {
  const openRemarks = drawing.remarks.filter((r) => !r.resolved);
  if (openRemarks.length === 0) return null;
  if (openRemarks.some((r) => r.content.toLowerCase().includes('#urgent'))) return 'urgent';
  if (openRemarks.some((r) => r.content.toLowerCase().includes('#hold'))) return 'hold';
  if (openRemarks.some((r) => r.content.startsWith('#'))) return 'tag';
  return 'note';
}

export function InventoryDemoApp() {
  const toast = useToast();
  const [projects, setProjects] = useState<DemoProject[]>(() => INITIAL_PROJECTS);
  const [activeProjectId, setActiveProjectId] = useState<string>(INITIAL_PROJECTS[0].id);
  const [isEditMode, setIsEditMode] = useState(true);

  const [commandInput, setCommandInput] = useState('');
  const [filterQuery, setFilterQuery] = useState('');
  const [disciplineFilter, setDisciplineFilter] = useState<string | null>(null);
  const [statusFilters, setStatusFilters] = useState<Set<string>>(() => new Set());
  const [daysSort, setDaysSort] = useState<'none' | 'asc' | 'desc'>('none');
  const [lastChangeSort, setLastChangeSort] = useState<'none' | 'asc' | 'desc'>('none');

  const [page, setPage] = useState(1);
  const [pageSize, setPageSize] = useState(15);
  const [selectedIds, setSelectedIds] = useState<Set<string>>(() => new Set());
  const [flashingIds, setFlashingIds] = useState<Set<string>>(() => new Set());

  const [activeDrawingId, setActiveDrawingId] = useState<string | null>(null);
  const [deleteTarget, setDeleteTarget] = useState<DemoDrawing | null>(null);
  const [showBulkLoad, setShowBulkLoad] = useState(false);
  const [showTeamSetup, setShowTeamSetup] = useState(false);
  const [showImportReplies, setShowImportReplies] = useState(false);

  const activeProject = useMemo(
    () => projects.find((p) => p.id === activeProjectId) || projects[0],
    [projects, activeProjectId]
  );

  const drawings = activeProject.drawings;

  const updateProjectDrawings = useCallback(
    (updater: (prev: DemoDrawing[]) => DemoDrawing[]) => {
      setProjects((prevProjects) =>
        prevProjects.map((proj) =>
          proj.id === activeProject.id ? { ...proj, drawings: updater(proj.drawings) } : proj
        )
      );
    },
    [activeProject.id]
  );

  const flashDrawings = useCallback((ids: string[]) => {
    if (ids.length === 0) return;
    setFlashingIds(new Set(ids));
    window.setTimeout(() => {
      setFlashingIds(new Set());
    }, 1650);
  }, []);

  const updateSingleDrawing = useCallback(
    (drawingId: string, patch: Partial<DemoDrawing>, historyNote?: string) => {
      updateProjectDrawings((prev) =>
        prev.map((d) => {
          if (d.id !== drawingId) return d;
          const nextHistory = historyNote
            ? [
                ...d.statusHistory,
                {
                  id: `hist-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`,
                  content: historyNote,
                  createdAt: new Date().toISOString(),
                },
              ]
            : d.statusHistory;
          return { ...d, ...patch, statusHistory: nextHistory };
        })
      );
    },
    [updateProjectDrawings]
  );

  const handleAddRemark = useCallback(
    (drawingId: string, content: string) => {
      const nextRemark = {
        id: `rem-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`,
        content,
        createdAt: new Date().toISOString(),
        resolved: false,
      };
      updateProjectDrawings((prev) =>
        prev.map((d) => (d.id === drawingId ? { ...d, remarks: [...d.remarks, nextRemark] } : d))
      );
    },
    [updateProjectDrawings]
  );

  const handleToggleRemark = useCallback(
    (drawingId: string, remarkId: string) => {
      updateProjectDrawings((prev) =>
        prev.map((d) =>
          d.id === drawingId
            ? {
                ...d,
                remarks: d.remarks.map((r) => (r.id === remarkId ? { ...r, resolved: !r.resolved } : r)),
              }
            : d
        )
      );
    },
    [updateProjectDrawings]
  );

  const handleToggleTrackerDone = useCallback(
    (drawingId: string, reviewer: string) => {
      updateProjectDrawings((prev) =>
        prev.map((d) => {
          if (d.id !== drawingId) return d;
          const current = Boolean(d.trackerDoneBy?.[reviewer]);
          return {
            ...d,
            trackerDoneBy: {
              ...(d.trackerDoneBy || {}),
              [reviewer]: !current,
            },
          };
        })
      );
    },
    [updateProjectDrawings]
  );

  const matchesSearch = useCallback(
    (d: DemoDrawing) => {
      const q = filterQuery.trim().toLowerCase();
      if (!q) return true;
      return (
        d.customId.toLowerCase().includes(q) ||
        d.drawingNo.toLowerCase().includes(q) ||
        d.title.toLowerCase().includes(q) ||
        d.discipline.toLowerCase().includes(q) ||
        d.assignees.some((a) => a.toLowerCase().includes(q)) ||
        d.remarks.some((r) => r.content.toLowerCase().includes(q))
      );
    },
    [filterQuery]
  );

  const matchesFilterToken = useCallback((d: DemoDrawing, token: string): boolean => {
    const days = getDeadlineDays(d);
    if (token === 'Overdue') return d.status === 'Reviewing' && days !== null && days < 0;
    if (token === 'Warning') return d.status === 'Reviewing' && days !== null && days >= 0 && days <= 3;
    if (token === 'Ready') return isDrawingReady(d);
    if (token === 'Checked') return Boolean(d.checked);
    if (token === 'Unchecked') return !d.checked;
    if (token === '1W Change') {
      if (d.statusHistory.length === 0) return false;
      const last = d.statusHistory[d.statusHistory.length - 1];
      return differenceInDays(new Date(), new Date(last.createdAt)) <= 7;
    }
    return d.status === token;
  }, []);

  const searchScopedDrawings = useMemo(
    () =>
      drawings.filter((d) => {
        if (!matchesSearch(d)) return false;
        if (disciplineFilter && d.discipline !== disciplineFilter) return false;
        return true;
      }),
    [drawings, matchesSearch, disciplineFilter]
  );

  const filteredDrawings = useMemo(() => {
    let list =
      statusFilters.size === 0
        ? searchScopedDrawings
        : searchScopedDrawings.filter((d) =>
            Array.from(statusFilters).every((token) => matchesFilterToken(d, token))
          );

    if (daysSort !== 'none') {
      list = [...list].sort((a, b) => {
        const da = getDeadlineDays(a) ?? Number.POSITIVE_INFINITY;
        const db = getDeadlineDays(b) ?? Number.POSITIVE_INFINITY;
        const diff = da - db;
        return diff !== 0 ? (daysSort === 'asc' ? diff : -diff) : a.customId.localeCompare(b.customId);
      });
    } else if (lastChangeSort !== 'none') {
      list = [...list].sort((a, b) => {
        const ta = getLastStatusDate(a)?.getTime() ?? 0;
        const tb = getLastStatusDate(b)?.getTime() ?? 0;
        const diff = ta - tb;
        return diff !== 0 ? (lastChangeSort === 'asc' ? diff : -diff) : a.customId.localeCompare(b.customId);
      });
    }

    return list;
  }, [searchScopedDrawings, statusFilters, matchesFilterToken, daysSort, lastChangeSort]);

  useEffect(() => {
    setPage(1);
  }, [activeProjectId, filterQuery, disciplineFilter, statusFilters, daysSort, lastChangeSort, pageSize]);

  const totalPages = Math.max(1, Math.ceil(filteredDrawings.length / pageSize));
  const safePage = Math.min(page, totalPages);
  const startIdx = (safePage - 1) * pageSize;
  const paginatedDrawings = useMemo(
    () => filteredDrawings.slice(startIdx, startIdx + pageSize),
    [filteredDrawings, startIdx, pageSize]
  );

  // KPI metrics (project-wide)
  const kpiStats = useMemo(() => {
    const total = drawings.length;
    const reviewing = drawings.filter((d) => d.status === 'Reviewing').length;
    const waiting = drawings.filter((d) => d.status === 'Waiting Reply').length;
    const approved = drawings.filter((d) => d.status === 'Approved').length;
    const overdue = drawings.filter((d) => matchesFilterToken(d, 'Overdue')).length;
    const openComments = drawings.reduce((sum, d) => sum + d.manualOpenCommentsCount, 0);
    const completionRatio = total > 0 ? approved / total : 0;
    const byDiscipline = DISCIPLINES.map((disc) => ({
      name: disc,
      short: disc.split(' ')[0],
      count: drawings.filter((d) => d.discipline === disc).length,
    })).filter((d) => d.count > 0);
    return { total, reviewing, waiting, approved, overdue, openComments, completionRatio, byDiscipline };
  }, [drawings, matchesFilterToken]);

  const progressCount = useMemo(
    () =>
      searchScopedDrawings.filter(
        (d) => d.status === 'Reviewing' || d.status === 'Waiting Reply' || d.status === 'Approved'
      ).length,
    [searchScopedDrawings]
  );

  const getFilterCount = useCallback(
    (token: string) => {
      if (statusFilters.has(token)) return filteredDrawings.length;
      const next = new Set(statusFilters);
      next.add(token);
      const tokens = Array.from(next);
      return searchScopedDrawings.filter((d) => tokens.every((t) => matchesFilterToken(d, t))).length;
    },
    [statusFilters, filteredDrawings.length, searchScopedDrawings, matchesFilterToken]
  );

  const toggleStatusFilter = (token: string) => {
    setStatusFilters((prev) => {
      const next = new Set(prev);
      if (next.has(token)) next.delete(token);
      else next.add(token);
      return next;
    });
  };

  const toggleSingleCardFilter = (token: string) => {
    setStatusFilters((prev) => {
      if (prev.size === 1 && prev.has(token)) return new Set();
      return new Set([token]);
    });
  };

  const resetAllFilters = () => {
    setFilterQuery('');
    setDisciplineFilter(null);
    setStatusFilters(new Set());
    setDaysSort('none');
    setLastChangeSort('none');
  };

  // Terminal command handler (matching PAhub CommandBar grammar)
  const executeCommand = (rawInput: string) => {
    const trimmed = rawInput.trim();
    if (!trimmed) return;

    const showMatch = trimmed.match(/^(show|ls)\s*[:：]\s*(.+)$/i);
    if (showMatch) {
      const q = showMatch[2].trim();
      setFilterQuery(q);
      setCommandInput('');
      toast.info(`Filtered Inventory by "${q}"`);
      return;
    }

    if (/^(reset|clr|clear)$/i.test(trimmed)) {
      resetAllFilters();
      setCommandInput('');
      toast.info('Cleared Inventory filters.');
      return;
    }

    if (!trimmed.startsWith('@')) {
      setFilterQuery(trimmed);
      setCommandInput('');
      return;
    }

    if (!isEditMode) {
      toast.error('Administrator permission required to execute terminal mutations.');
      return;
    }

    // 1. Batch status: @R 001,002 | @W ... | @A ...
    const batchMatch = trimmed.match(/^@([RWA])\s+(.+)$/i);
    if (batchMatch) {
      const cmd = batchMatch[1].toLowerCase();
      const targetStatus: DrawingStatus =
        cmd === 'r' ? 'Reviewing' : cmd === 'w' ? 'Waiting Reply' : 'Approved';
      const ids = batchMatch[2].split(/[,，\s]+/).map((s) => s.trim().toLowerCase()).filter(Boolean);
      const matched = drawings.filter(
        (d) => ids.includes(d.customId.toLowerCase()) || ids.includes(d.drawingNo.toLowerCase())
      );
      if (matched.length > 0) {
        const matchedIds = matched.map((m) => m.id);
        updateProjectDrawings((prev) =>
          prev.map((d) =>
            matchedIds.includes(d.id)
              ? {
                  ...d,
                  status: targetStatus,
                  statusHistory: [
                    ...d.statusHistory,
                    {
                      id: `hist-${Date.now()}-${d.customId}`,
                      content: `Status: ${d.status} -> ${targetStatus} (Terminal)`,
                      createdAt: new Date().toISOString(),
                    },
                  ],
                }
              : d
          )
        );
        flashDrawings(matchedIds);
        setCommandInput('');
        toast.success(`Updated ${matched.length} drawing(s) to ${targetStatus}.`);
        return;
      }
    }

    // 2. Generic @ID1,ID2 <action>
    const generic = trimmed.match(/^@(.+?)\s+(.+)$/);
    if (!generic) {
      toast.error('Command format: @001 remark | @001 c:10/2 | @R 001,002');
      return;
    }

    const [, idPart, actionPart] = generic;
    const idTokens = idPart.split(/[,，\s]+/).map((s) => s.trim().toLowerCase()).filter(Boolean);
    const targets = drawings.filter((d) =>
      idTokens.some(
        (tok) =>
          d.customId.toLowerCase() === tok ||
          d.drawingNo.toLowerCase() === tok ||
          d.drawingNo.toLowerCase().includes(tok)
      )
    );

    if (targets.length === 0) {
      toast.error(`No matching drawing found for "${idPart}".`);
      return;
    }

    const targetIds = targets.map((t) => t.id);

    // c:total/open
    const cmtMatch = actionPart.match(/^c[:：](\d+)\/(\d+)$/i);
    if (cmtMatch) {
      if (targets.some((t) => t.hasPcf)) {
        toast.error('Comment count is managed by the PCF and cannot be edited manually.');
        return;
      }
      const total = parseInt(cmtMatch[1], 10);
      const open = parseInt(cmtMatch[2], 10);
      updateProjectDrawings((prev) =>
        prev.map((d) =>
          targetIds.includes(d.id)
            ? { ...d, manualCommentsCount: total, manualOpenCommentsCount: open }
            : d
        )
      );
      flashDrawings(targetIds);
      setCommandInput('');
      toast.success(`Set comments to ${total}/${open} on ${targets.length} drawing(s).`);
      return;
    }

    // v:ver or rd:round
    const verMatch = actionPart.match(/^(v|rd)[:：](.+)$/i);
    if (verMatch) {
      if (verMatch[1].toLowerCase() === 'rd') {
        toast.error('Round transitions are managed automatically by stage changes or PCF.');
        return;
      }
      if (targets.some((t) => t.hasPcf)) {
        toast.error('Version is managed by the PCF and cannot be edited manually.');
        return;
      }
      const ver = verMatch[2].trim();
      updateProjectDrawings((prev) =>
        prev.map((d) => (targetIds.includes(d.id) ? { ...d, version: ver } : d))
      );
      flashDrawings(targetIds);
      setCommandInput('');
      toast.success(`Updated version to ${ver} on ${targets.length} drawing(s).`);
      return;
    }

    // due:YYYY-MM-DD
    const dueMatch = actionPart.match(/^(due|dl)[:：](.+)$/i);
    if (dueMatch) {
      const parsedDate = new Date(dueMatch[2].trim());
      if (Number.isNaN(parsedDate.getTime())) {
        toast.error(`Invalid deadline date: ${dueMatch[2]}`);
        return;
      }
      updateProjectDrawings((prev) =>
        prev.map((d) =>
          targetIds.includes(d.id) ? { ...d, reviewDeadline: parsedDate.toISOString() } : d
        )
      );
      flashDrawings(targetIds);
      setCommandInput('');
      toast.success(`Updated review deadline on ${targets.length} drawing(s).`);
      return;
    }

    // to: / add: / rm:
    const assignMatch = actionPart.match(/^(assign|to|add|plus|rm|drop)[:：]\s*(.+)$/i);
    if (assignMatch) {
      const cmd = assignMatch[1].toLowerCase();
      const names = assignMatch[2].split(/[,，\s]+/).map((n) => n.trim()).filter(Boolean);
      updateProjectDrawings((prev) =>
        prev.map((d) => {
          if (!targetIds.includes(d.id)) return d;
          let next = [...d.assignees];
          if (cmd === 'assign' || cmd === 'to') next = names;
          else if (cmd === 'add' || cmd === 'plus') {
            names.forEach((n) => {
              if (!next.some((existing) => existing.toLowerCase() === n.toLowerCase())) next.push(n);
            });
          } else {
            next = next.filter((existing) => !names.some((n) => n.toLowerCase() === existing.toLowerCase()));
          }
          return { ...d, assignees: next };
        })
      );
      flashDrawings(targetIds);
      setCommandInput('');
      toast.success(`Updated reviewers on ${targets.length} drawing(s).`);
      return;
    }

    // -#tag
    const rmTagMatch = actionPart.match(/^-#(.+)$/);
    if (rmTagMatch) {
      const tag = `#${rmTagMatch[1].trim().toLowerCase()}`;
      updateProjectDrawings((prev) =>
        prev.map((d) =>
          targetIds.includes(d.id)
            ? { ...d, remarks: d.remarks.filter((r) => r.content.toLowerCase() !== tag) }
            : d
        )
      );
      flashDrawings(targetIds);
      setCommandInput('');
      toast.info(`Removed ${tag} from ${targets.length} drawing(s).`);
      return;
    }

    // Default: log internal remark
    updateProjectDrawings((prev) =>
      prev.map((d) =>
        targetIds.includes(d.id)
          ? {
              ...d,
              remarks: [
                ...d.remarks,
                {
                  id: `rem-${Date.now()}-${d.customId}`,
                  content: actionPart.trim(),
                  createdAt: new Date().toISOString(),
                  resolved: false,
                },
              ],
            }
          : d
      )
    );
    flashDrawings(targetIds);
    setCommandInput('');
    toast.success(`Logged remark on ${targets.length} drawing(s).`);
  };

  // Selection helpers
  const allVisibleSelected =
    paginatedDrawings.length > 0 && paginatedDrawings.every((d) => selectedIds.has(d.id));

  const toggleSelectAllVisible = () => {
    setSelectedIds((prev) => {
      const next = new Set(prev);
      if (allVisibleSelected) {
        paginatedDrawings.forEach((d) => next.delete(d.id));
      } else {
        paginatedDrawings.forEach((d) => next.add(d.id));
      }
      return next;
    });
  };

  const toggleRowSelect = (drawingId: string) => {
    setSelectedIds((prev) => {
      const next = new Set(prev);
      if (next.has(drawingId)) next.delete(drawingId);
      else next.add(drawingId);
      return next;
    });
  };

  const applyBatchSelectionStatus = (status: DrawingStatus) => {
    if (!isEditMode) {
      toast.error('Administrator permission required.');
      return;
    }
    const ids = Array.from(selectedIds);
    updateProjectDrawings((prev) =>
      prev.map((d) =>
        ids.includes(d.id)
          ? {
              ...d,
              status,
              statusHistory: [
                ...d.statusHistory,
                {
                  id: `hist-${Date.now()}-${d.customId}`,
                  content: `Status: ${d.status} -> ${status} (Batch)`,
                  createdAt: new Date().toISOString(),
                },
              ],
            }
          : d
      )
    );
    flashDrawings(ids);
    setSelectedIds(new Set());
    toast.success(`Moved ${ids.length} selected drawing(s) to ${status}.`);
  };

  const syncAllChecked = () => {
    if (!isEditMode) {
      toast.error('Administrator permission required.');
      return;
    }
    const pendingSync = drawings.filter((d) => d.checked && !d.checkedSynced).length;
    updateProjectDrawings((prev) =>
      prev.map((d) => (d.checked && !d.checkedSynced ? { ...d, checkedSynced: true } : d))
    );
    toast.success(
      pendingSync > 0
        ? `Synchronized ${pendingSync} local check mark(s) to hub.`
        : 'All checked drawings are already synchronized.'
    );
  };

  const activeDrawing = useMemo(
    () => drawings.find((d) => d.id === activeDrawingId) || null,
    [drawings, activeDrawingId]
  );

  const activeDrawerIdx = useMemo(
    () => (activeDrawing ? filteredDrawings.findIndex((d) => d.id === activeDrawing.id) : -1),
    [activeDrawing, filteredDrawings]
  );

  return (
    <>
      <div className="shell">
        <InventoryTopBar
          projects={projects}
          activeProject={activeProject}
          onSelectProject={(projectId) => {
            setActiveProjectId(projectId);
            setSelectedIds(new Set());
            setActiveDrawingId(null);
            resetAllFilters();
            const picked = projects.find((p) => p.id === projectId);
            if (picked) toast.info(`Switched workspace to ${picked.name}`);
          }}
          isEditMode={isEditMode}
          onToggleEditMode={() => {
            setIsEditMode((prev) => {
              const next = !prev;
              toast.info(next ? 'Administrator edit mode enabled.' : 'Switched to Reviewer (read-only) mode.');
              return next;
            });
          }}
        />

        <div className="page-transition-wrapper">
          <main className="workspace">
            {/* Editorial Hero */}
            <header className="hero nbRise">
              <div className="heroMain">
                <p className="eyebrow">
                  {activeProject.code} · {activeProject.shipyard} · {activeProject.vesselType}
                </p>
                <h2>
                  Drawing <em>Inventory</em>
                </h2>
                <p className="heroProject">
                  {activeProject.name} — Plan approval register, PCF telemetry &amp; terminal batch control
                </p>
              </div>

              <div className="heroMeta">
                <div className="paHeroRulerWrap" title="Approved completion ratio">
                  <div className="paHeroRulerHead">
                    <span className="nbLabel">Completion</span>
                    <span className="paHeroRulerPct">
                      {Math.round(kpiStats.completionRatio * 100)}%
                    </span>
                  </div>
                  <div className="nbRuler">
                    <i style={{ '--p': kpiStats.completionRatio } as React.CSSProperties} />
                  </div>
                </div>

                <button
                  type="button"
                  className="nbButton"
                  disabled={!isEditMode}
                  onClick={syncAllChecked}
                  title="Synchronize local check marks"
                >
                  <RefreshCw size={13} />
                  Sync Checks
                </button>

                <button type="button" className="nbButton" onClick={() => window.print()}>
                  <Printer size={13} />
                  Print List
                </button>

                <button
                  type="button"
                  className="nbButton nbButton--primary"
                  disabled={!isEditMode}
                  onClick={() => setShowBulkLoad(true)}
                >
                  <FileUp size={13} />
                  Bulk Load
                </button>
              </div>
            </header>

            {/* KPI Workbench Cards */}
            <WorkbenchCardGrid layout="wide-second" label="Inventory Summary">
              <WorkbenchCard
                index={0}
                title="Total Drawings"
                value={kpiStats.total}
                tone="accent"
                active={statusFilters.size === 0 && !disciplineFilter}
                onClick={resetAllFilters}
                hint="Reset all filters"
              >
                <div className="nbCaption">
                  <b>{kpiStats.approved}</b> approved · Round A {activeProject.roundACycle}d
                </div>
              </WorkbenchCard>

              <WorkbenchCard
                index={1}
                title="Disciplines"
                tone="accent"
                hint="Click a discipline chip to scope the register"
              >
                <div className="disciplineChips">
                  {kpiStats.byDiscipline.map((disc) => {
                    const isOn = disciplineFilter === disc.name;
                    return (
                      <button
                        key={disc.name}
                        type="button"
                        className={`disciplineChip disciplineChip--btn${isOn ? ' isActive' : ''}`}
                        onClick={() => setDisciplineFilter((prev) => (prev === disc.name ? null : disc.name))}
                      >
                        {disc.short} <b>{disc.count}</b>
                      </button>
                    );
                  })}
                </div>
              </WorkbenchCard>

              <WorkbenchCard
                index={2}
                title="Reviewing"
                value={kpiStats.reviewing}
                tone="orange"
                active={statusFilters.size === 1 && statusFilters.has('Reviewing')}
                onClick={() => toggleSingleCardFilter('Reviewing')}
              />

              <WorkbenchCard
                index={3}
                title="Waiting Yard"
                value={kpiStats.waiting}
                tone="warn"
                active={statusFilters.size === 1 && statusFilters.has('Waiting Reply')}
                onClick={() => toggleSingleCardFilter('Waiting Reply')}
              />

              <WorkbenchCard
                index={4}
                title="Approved"
                value={kpiStats.approved}
                tone="success"
                active={statusFilters.size === 1 && statusFilters.has('Approved')}
                onClick={() => toggleSingleCardFilter('Approved')}
              />

              <WorkbenchCard
                index={5}
                title="Overdue"
                value={kpiStats.overdue}
                tone="danger"
                active={statusFilters.size === 1 && statusFilters.has('Overdue')}
                onClick={() => toggleSingleCardFilter('Overdue')}
              >
                <div className="nbCaption">
                  <b>{kpiStats.openComments}</b> open comments
                </div>
              </WorkbenchCard>
            </WorkbenchCardGrid>

            {/* PAhub Command Terminal */}
            <section className={`paTerminal nbCard nbRise${!isEditMode ? ' isReadOnly' : ''}`}>
              <form
                className="paTerminalForm"
                onSubmit={(e) => {
                  e.preventDefault();
                  executeCommand(commandInput);
                }}
              >
                <span className="paTerminalIcon" aria-hidden="true">
                  <Terminal size={14} />
                </span>
                <input
                  type="text"
                  className="paTerminalInput"
                  value={commandInput}
                  onChange={(e) => setCommandInput(e.target.value)}
                  placeholder={
                    isEditMode
                      ? 'Terminal: @001 #urgent Note OR @R 011,017 OR @021 c:8/2 OR show:piping'
                      : 'Terminal read-only in Reviewer mode (use show:query or switch to Admin)'
                  }
                />
                <button
                  type="submit"
                  className="nbButton nbButton--primary"
                  disabled={!commandInput.trim()}
                >
                  <Send size={13} />
                  Execute
                </button>
              </form>

              <div className="paTerminalHints">
                <span className="paTerminalHintLabel">Try Command:</span>
                {QUICK_COMMANDS.map((item) => (
                  <button
                    key={item.cmd}
                    type="button"
                    className="paTerminalChip"
                    onClick={() => setCommandInput(item.cmd)}
                  >
                    <code>{item.cmd}</code>
                    <span>{item.hint}</span>
                  </button>
                ))}
              </div>
            </section>

            {/* PAhub Grouped Stage Filter Strip */}
            <section className="paModeGroups nbRise" aria-label="Stage and derived filters">
              <button
                type="button"
                className={`modeButton${statusFilters.size === 0 ? ' isActive' : ''}`}
                onClick={() => setStatusFilters(new Set())}
              >
                <Layers size={12} />
                All Units
                <span className="modeButtonCount hasCount">{searchScopedDrawings.length}</span>
              </button>

              <span className="paModeDivider" aria-hidden="true" />

              <button
                type="button"
                className={`modeButton${statusFilters.has('Pending') ? ' isActive' : ''}`}
                onClick={() => toggleStatusFilter('Pending')}
              >
                Pending
                <span className="modeButtonCount">{getFilterCount('Pending')}</span>
              </button>

              <span className="paProgressPill" title="Reviewing + Waiting Reply + Approved">
                Progress
                <span className="modeButtonCount hasCount">{progressCount}</span>
              </span>

              <span className="paModeDivider" aria-hidden="true" />

              <button
                type="button"
                className={`modeButton paModeToneWarn${statusFilters.has('Reviewing') ? ' isActive' : ''}`}
                onClick={() => toggleStatusFilter('Reviewing')}
              >
                Reviewing
                <span className="modeButtonCount hasCount">{getFilterCount('Reviewing')}</span>
              </button>

              <button
                type="button"
                className={`modeButton paModeToneInfo${statusFilters.has('Waiting Reply') ? ' isActive' : ''}`}
                onClick={() => toggleStatusFilter('Waiting Reply')}
              >
                Waiting
                <span className="modeButtonCount hasCount">{getFilterCount('Waiting Reply')}</span>
              </button>

              <button
                type="button"
                className={`modeButton${statusFilters.has('Approved') ? ' isActive' : ''}`}
                onClick={() => toggleStatusFilter('Approved')}
              >
                Approved
                <span className="modeButtonCount hasCount">{getFilterCount('Approved')}</span>
              </button>

              <span className="paModeDivider" aria-hidden="true" />

              <button
                type="button"
                className={`modeButton${statusFilters.has('Ready') ? ' isActive' : ''}`}
                onClick={() => toggleStatusFilter('Ready')}
              >
                Ready
                <span className="modeButtonCount hasCount">{getFilterCount('Ready')}</span>
              </button>

              <button
                type="button"
                className={`modeButton paModeToneWarn${statusFilters.has('Warning') ? ' isActive' : ''}`}
                onClick={() => toggleStatusFilter('Warning')}
              >
                Warning
                <span className="modeButtonCount hasCount">{getFilterCount('Warning')}</span>
              </button>

              <button
                type="button"
                className={`modeButton paModeToneDanger${statusFilters.has('Overdue') ? ' isActive' : ''}`}
                onClick={() => toggleStatusFilter('Overdue')}
              >
                Overdue
                <span className="modeButtonCount hasCount">{getFilterCount('Overdue')}</span>
              </button>

              <span className="paModeDivider" aria-hidden="true" />

              <button
                type="button"
                className={`modeButton paModeToneInfo${statusFilters.has('1W Change') ? ' isActive' : ''}`}
                onClick={() => toggleStatusFilter('1W Change')}
              >
                <Clock size={12} />
                1W Change
                <span className="modeButtonCount hasCount">{getFilterCount('1W Change')}</span>
              </button>

              <span className="paModeDivider" aria-hidden="true" />

              <button
                type="button"
                className={`modeButton${statusFilters.has('Checked') ? ' isActive' : ''}`}
                onClick={() => toggleStatusFilter('Checked')}
              >
                Checked
                <span className="modeButtonCount">{getFilterCount('Checked')}</span>
              </button>

              <button
                type="button"
                className={`modeButton${statusFilters.has('Unchecked') ? ' isActive' : ''}`}
                onClick={() => toggleStatusFilter('Unchecked')}
              >
                Unchecked
                <span className="modeButtonCount">{getFilterCount('Unchecked')}</span>
              </button>
            </section>

            {/* Operational Table Section */}
            <section className="fullWidthTable">
              <div className="tableTools">
                <div className="dashboardToolsFilters">
                  <div className="searchField">
                    <Search size={14} className="searchFieldIcon" aria-hidden="true" />
                    <input
                      type="text"
                      className="searchFieldInput"
                      placeholder="Search ID, drawing no., title, reviewer..."
                      value={filterQuery}
                      onChange={(e) => setFilterQuery(e.target.value)}
                    />
                    {filterQuery && (
                      <button
                        type="button"
                        className="searchFieldClear"
                        onClick={() => setFilterQuery('')}
                        aria-label="Clear search"
                      >
                        <X size={13} />
                      </button>
                    )}
                  </div>

                  <p className="dashboardCount nbMono">
                    <CountUp value={filteredDrawings.length} /> / {drawings.length} drawings
                    {disciplineFilter ? ` · ${disciplineFilter}` : ''}
                  </p>

                  {(filterQuery || disciplineFilter || statusFilters.size > 0 || daysSort !== 'none' || lastChangeSort !== 'none') && (
                    <button type="button" className="nbLinkButton" onClick={resetAllFilters}>
                      <FilterX size={12} style={{ verticalAlign: 'middle', marginRight: 3 }} />
                      Reset Filters
                    </button>
                  )}
                </div>

                <div className="dashboardToolsActions">
                  <button
                    type="button"
                    className="nbButton"
                    disabled={!isEditMode}
                    onClick={() => setShowImportReplies(true)}
                  >
                    <DownloadCloud size={13} />
                    Import Replies
                  </button>
                  <button
                    type="button"
                    className="nbButton"
                    disabled={!isEditMode}
                    onClick={() => setShowTeamSetup(true)}
                  >
                    <Layers size={13} />
                    Team Setup
                  </button>
                </div>
              </div>

              {selectedIds.size > 0 && (
                <div className="nbSelectionBar" role="region" aria-label="Batch selection actions">
                  <div className="nbSelectionBar__left">
                    <span>{selectedIds.size} drawing(s) selected</span>
                  </div>
                  <div className="nbSelectionBar__actions">
                    <button
                      type="button"
                      className="nbButton"
                      disabled={!isEditMode}
                      onClick={() => applyBatchSelectionStatus('Reviewing')}
                    >
                      Set Reviewing
                    </button>
                    <button
                      type="button"
                      className="nbButton"
                      disabled={!isEditMode}
                      onClick={() => applyBatchSelectionStatus('Waiting Reply')}
                    >
                      Set Waiting
                    </button>
                    <button
                      type="button"
                      className="nbButton nbButton--primary"
                      disabled={!isEditMode}
                      onClick={() => applyBatchSelectionStatus('Approved')}
                    >
                      Approve Selected
                    </button>
                    <button type="button" className="nbButton" onClick={() => setSelectedIds(new Set())}>
                      Clear
                    </button>
                  </div>
                </div>
              )}

              <div className="tableWrap">
                {paginatedDrawings.length === 0 ? (
                  <EmptyState
                    title="No drawings match the current filters"
                    description="Adjust the search keyword, discipline chip, or stage filter pills to view matching drawings."
                    actionLabel="Reset All Filters"
                    onAction={resetAllFilters}
                  />
                ) : (
                  <table className="dashboardTable responsiveTable paTable">
                    <thead>
                      <tr>
                        <th style={{ width: 34, textAlign: 'center' }}>
                          <input
                            type="checkbox"
                            className="nbCheckbox"
                            checked={allVisibleSelected}
                            onChange={toggleSelectAllVisible}
                            aria-label="Select all visible rows"
                          />
                        </th>
                        <th className="paColId">ID</th>
                        <th className="paColCode">Code</th>
                        <th className="paColVer">Ver</th>
                        <th className="paColRd">Rd</th>
                        <th className="paColDisc">Discipline</th>
                        <th className="paColTitle">Drawing Title</th>
                        <th className="paColDate">
                          <button
                            type="button"
                            className="paSortBtn"
                            onClick={() => {
                              setLastChangeSort((prev) =>
                                prev === 'asc' ? 'desc' : prev === 'desc' ? 'none' : 'asc'
                              );
                              setDaysSort('none');
                            }}
                          >
                            Last Chg {lastChangeSort === 'asc' ? '↑' : lastChangeSort === 'desc' ? '↓' : '↕'}
                          </button>
                        </th>
                        <th className="paColWait">Wait</th>
                        <th className="paColDeadline">Deadline</th>
                        <th className="paColDays">
                          <button
                            type="button"
                            className="paSortBtn"
                            onClick={() => {
                              setDaysSort((prev) =>
                                prev === 'asc' ? 'desc' : prev === 'desc' ? 'none' : 'asc'
                              );
                              setLastChangeSort('none');
                            }}
                          >
                            Days {daysSort === 'asc' ? '↑' : daysSort === 'desc' ? '↓' : '↕'}
                          </button>
                        </th>
                        <th className="paColAssignees">Assignees</th>
                        <th className="paColStatus">Status</th>
                        <th className="paColCmt">Total</th>
                        <th className="paColOpen">Open</th>
                        <th className="paColCheck">Check</th>
                        <th className="paColActions" aria-label="Actions" />
                      </tr>
                    </thead>

                    <tbody>
                      {paginatedDrawings.map((drawing) => {
                        const isSelected = selectedIds.has(drawing.id) || activeDrawingId === drawing.id;
                        const isFlashing = flashingIds.has(drawing.id);
                        const remarkTone = getRemarkIndicatorTone(drawing);
                        const lastDate = getLastStatusDate(drawing);
                        const waitDays = getWaitDays(drawing);
                        const deadlineDays = getDeadlineDays(drawing);
                        const isOverdue = drawing.status === 'Reviewing' && deadlineDays !== null && deadlineDays < 0;
                        const isReady = isDrawingReady(drawing);

                        return (
                          <tr
                            key={drawing.id}
                            className={`record-row${isSelected ? ' isSelected' : ''}${isFlashing ? ' isFlashing' : ''}`}
                            onClick={() => setActiveDrawingId(drawing.id)}
                          >
                            <td
                              className="cellCheckbox"
                              onClick={(e) => e.stopPropagation()}
                            >
                              <input
                                type="checkbox"
                                className="nbCheckbox"
                                checked={selectedIds.has(drawing.id)}
                                onChange={() => toggleRowSelect(drawing.id)}
                                aria-label={`Select ${drawing.customId}`}
                              />
                            </td>

                            <td data-label="ID">
                              <span className="paIdCell">
                                {remarkTone && (
                                  <span
                                    className={`paRemarkDot paRemarkDot--${remarkTone}`}
                                    title="Has unresolved internal remarks"
                                  />
                                )}
                                {drawing.customId}
                              </span>
                            </td>

                            <td data-label="Code">
                              <span className="paCodeLink">{drawing.drawingNo}</span>
                            </td>

                            <td className="paColVer" data-label="Ver">
                              <span className="paChipCode">{drawing.version || '0'}</span>
                            </td>

                            <td className="paColRd" data-label="Rd">
                              <span className="nbMono" style={{ fontWeight: 700, color: 'var(--nb-muted-1)' }}>
                                {drawing.currentRound}
                              </span>
                            </td>

                            <td data-label="Discipline">
                              <span className="paDiscTag" title={drawing.discipline}>
                                {drawing.discipline}
                              </span>
                            </td>

                            <td className="cellPrimary" data-label="Title">
                              <div className="paTitleCell">
                                <span className="paTitleText" title={drawing.title}>
                                  {drawing.title}
                                </span>
                                {drawing.pcfOnline ? (
                                  <span className="paPcfDot" title={`${drawing.pcfOnline} editing PCF online`}>
                                    ● {drawing.pcfOnline}
                                  </span>
                                ) : null}
                                {isReady && <span className="nbTag nbTag--accent">Ready</span>}
                              </div>
                            </td>

                            <td className="paColDate" data-label="Last Change">
                              <span className="nbMono" style={{ fontSize: 11, color: 'var(--nb-muted-1)' }}>
                                {lastDate ? format(lastDate, 'MM-dd') : '—'}
                              </span>
                            </td>

                            <td className="paColWait" data-label="Wait">
                              {waitDays !== null ? (
                                <span
                                  className={`paMetricPill ${
                                    waitDays >= 14
                                      ? 'paMetricPill--danger'
                                      : waitDays >= 7
                                      ? 'paMetricPill--warn'
                                      : 'paMetricPill--muted'
                                  }`}
                                >
                                  {waitDays}d
                                </span>
                              ) : (
                                <span className="paMetricPill paMetricPill--muted">—</span>
                              )}
                            </td>

                            <td data-label="Deadline">
                              {drawing.reviewDeadline ? (
                                <span className={`paDeadlineText${isOverdue ? ' isOverdue' : ''}`}>
                                  <Clock size={11} />
                                  {format(new Date(drawing.reviewDeadline), 'MM-dd')}
                                </span>
                              ) : (
                                <span className="paMetricPill paMetricPill--muted">—</span>
                              )}
                            </td>

                            <td className="paColDays" data-label="Days">
                              {deadlineDays !== null ? (
                                <span
                                  className={`paMetricPill ${
                                    deadlineDays < 0
                                      ? 'paMetricPill--danger'
                                      : deadlineDays <= 3
                                      ? 'paMetricPill--warn'
                                      : 'paMetricPill--success'
                                  }`}
                                >
                                  {deadlineDays}d
                                </span>
                              ) : (
                                <span className="paMetricPill paMetricPill--muted">—</span>
                              )}
                            </td>

                            <td data-label="Assignees">
                              {drawing.assignees.length > 0 ? (
                                <div className="paAvatarGroup" title={drawing.assignees.join(', ')}>
                                  {drawing.assignees.map((person) => (
                                    <span key={person} className="paAvatar">
                                      {person
                                        .split(' ')
                                        .map((p) => p[0])
                                        .join('')
                                        .slice(0, 2)}
                                    </span>
                                  ))}
                                </div>
                              ) : (
                                <span className="paAvatarUnset">Unset</span>
                              )}
                            </td>

                            <td
                              className="paColStatus"
                              data-label="Status"
                              onClick={(e) => e.stopPropagation()}
                            >
                              <div className="paStatusSelectWrap">
                                <span
                                  className={`statusBadge ${
                                    isOverdue ? 'statusBadge--danger' : STATUS_BADGE_MAP[drawing.status]
                                  }`}
                                >
                                  {drawing.status}
                                </span>
                                {isOverdue && <span className="paOverdueHint">OVERDUE</span>}
                                <select
                                  disabled={!isEditMode}
                                  aria-label={`Change status for ${drawing.customId}`}
                                  value={drawing.status}
                                  onChange={(e) => {
                                    const next = e.target.value as DrawingStatus;
                                    updateSingleDrawing(
                                      drawing.id,
                                      { status: next },
                                      `Status: ${drawing.status} -> ${next} (Round ${drawing.currentRound})`
                                    );
                                    toast.success(`#${drawing.customId} status changed to ${next}`);
                                  }}
                                >
                                  {(['Pending', 'Reviewing', 'Waiting Reply', 'Approved'] as const).map(
                                    (statusOpt) => (
                                      <option key={statusOpt} value={statusOpt}>
                                        {statusOpt}
                                      </option>
                                    )
                                  )}
                                </select>
                              </div>
                            </td>

                            <td className="paColCmt" data-label="Total Cmt">
                              <span className="paMetricPill">{drawing.manualCommentsCount}</span>
                            </td>

                            <td className="paColOpen" data-label="Open Cmt">
                              <span
                                className={`paMetricPill ${
                                  drawing.manualOpenCommentsCount > 0
                                    ? 'paMetricPill--danger'
                                    : 'paMetricPill--muted'
                                }`}
                              >
                                {drawing.manualOpenCommentsCount}
                              </span>
                            </td>

                            <td
                              className="paColCheck"
                              data-label="Check"
                              onClick={(e) => e.stopPropagation()}
                            >
                              <button
                                type="button"
                                disabled={!isEditMode}
                                className={`paCheckBtn${
                                  drawing.checked
                                    ? drawing.checkedSynced
                                      ? ' isSynced'
                                      : ' isPendingSync'
                                    : ''
                                }`}
                                title={
                                  drawing.checked
                                    ? drawing.checkedSynced
                                      ? 'Checked (Synced)'
                                      : 'Checked (Pending Sync)'
                                    : 'Mark Checked'
                                }
                                onClick={() =>
                                  updateSingleDrawing(drawing.id, {
                                    checked: !drawing.checked,
                                    checkedSynced: false,
                                  })
                                }
                              >
                                <Check size={12} strokeWidth={3} />
                              </button>
                            </td>

                            <td
                              className="cellReport paColActions"
                              onClick={(e) => e.stopPropagation()}
                            >
                              <button
                                type="button"
                                disabled={!isEditMode}
                                className="nbIconButton nbIconButton--ghost paRowDangerBtn"
                                aria-label={`Delete ${drawing.customId}`}
                                onClick={() => setDeleteTarget(drawing)}
                              >
                                <Trash2 size={13} />
                              </button>
                            </td>
                          </tr>
                        );
                      })}
                    </tbody>
                  </table>
                )}
              </div>

              <Pagination
                page={safePage}
                pageCount={totalPages}
                from={filteredDrawings.length === 0 ? 0 : startIdx + 1}
                to={Math.min(startIdx + pageSize, filteredDrawings.length)}
                total={filteredDrawings.length}
                pageSize={pageSize}
                pageSizeOptions={[10, 15, 25, 50]}
                onPageChange={setPage}
                onPageSizeChange={(size) => {
                  setPageSize(size);
                  setPage(1);
                }}
                label="Inventory table pagination"
              />
            </section>
          </main>
        </div>

        <footer className="bottomStatusBar">
          <span className="appVersion appVersion--inline">PAhub Inventory · nbins-ui Demo</span>
          <span className="bottomStatusTag">PG DESIGN SYSTEM</span>
        </footer>
      </div>

      {/* Warm-Paper Slide-Over Detail Drawer */}
      <DrawingDetailDrawer
        drawing={activeDrawing}
        reviewers={REVIEWERS}
        disciplines={DISCIPLINES}
        isEditMode={isEditMode}
        canGoPrev={activeDrawerIdx > 0}
        canGoNext={activeDrawerIdx >= 0 && activeDrawerIdx < filteredDrawings.length - 1}
        onPrev={() => {
          if (activeDrawerIdx > 0) setActiveDrawingId(filteredDrawings[activeDrawerIdx - 1].id);
        }}
        onNext={() => {
          if (activeDrawerIdx >= 0 && activeDrawerIdx < filteredDrawings.length - 1) {
            setActiveDrawingId(filteredDrawings[activeDrawerIdx + 1].id);
          }
        }}
        onClose={() => setActiveDrawingId(null)}
        onUpdate={updateSingleDrawing}
        onAddRemark={handleAddRemark}
        onToggleRemark={handleToggleRemark}
        onToggleTrackerDone={handleToggleTrackerDone}
      />

      {/* Native <dialog> Modals */}
      <BulkLoadDialog
        open={showBulkLoad}
        onClose={() => setShowBulkLoad(false)}
        onImport={(rows) => {
          const added: DemoDrawing[] = rows.map((row, idx) => ({
            id: `${activeProject.id}-bulk-${Date.now()}-${idx}`,
            customId: row.customId,
            drawingNo: row.drawingNo,
            title: row.title,
            discipline: row.discipline,
            assignees: activeProject.defaultTeam[row.discipline] || [],
            status: 'Pending',
            currentRound: '0',
            version: '0',
            manualCommentsCount: 0,
            manualOpenCommentsCount: 0,
            remarks: [],
            statusHistory: [
              {
                id: `hist-bulk-${Date.now()}-${idx}`,
                content: 'Registered via Bulk Load (Pending)',
                createdAt: new Date().toISOString(),
              },
            ],
          }));
          updateProjectDrawings((prev) => [...added, ...prev]);
          flashDrawings(added.map((a) => a.id));
        }}
      />

      <TeamSetupDialog
        open={showTeamSetup}
        disciplines={DISCIPLINES}
        reviewers={REVIEWERS}
        teamMap={activeProject.defaultTeam}
        onClose={() => setShowTeamSetup(false)}
        onSave={(nextMap) => {
          setProjects((prev) =>
            prev.map((p) => (p.id === activeProject.id ? { ...p, defaultTeam: nextMap } : p))
          );
        }}
      />

      <ImportRepliesDialog
        open={showImportReplies}
        candidates={BUILDER_REPLY_CANDIDATES}
        onClose={() => setShowImportReplies(false)}
        onApply={(selectedCandidateIds) => {
          const chosen = BUILDER_REPLY_CANDIDATES.filter((c) => selectedCandidateIds.includes(c.id));
          const updatedIds: string[] = [];
          updateProjectDrawings((prev) =>
            prev.map((d) => {
              const hit = chosen.find((c) => c.drawingId === d.id || c.customId === d.customId);
              if (!hit) return d;
              updatedIds.push(d.id);
              const nextStatus: DrawingStatus = d.status === 'Waiting Reply' ? 'Reviewing' : d.status;
              return {
                ...d,
                status: nextStatus,
                currentRound: hit.round,
                manualCommentsCount: hit.totalComments,
                manualOpenCommentsCount: hit.remainingOpen,
                statusHistory: [
                  ...d.statusHistory,
                  {
                    id: `hist-reply-${Date.now()}-${d.customId}`,
                    content: `Status: ${d.status} -> ${nextStatus} (Yard Reply Imported · Rd ${hit.round})`,
                    createdAt: new Date().toISOString(),
                  },
                ],
              };
            })
          );
          flashDrawings(updatedIds);
        }}
      />

      <DeleteConfirmDialog
        drawing={deleteTarget}
        onClose={() => setDeleteTarget(null)}
        onConfirm={(id) => {
          updateProjectDrawings((prev) => prev.filter((d) => d.id !== id));
          if (activeDrawingId === id) setActiveDrawingId(null);
          setSelectedIds((prev) => {
            const next = new Set(prev);
            next.delete(id);
            return next;
          });
        }}
      />

      {/* Formal A4 Print View */}
      <section className="paPrintSheet" aria-hidden="true">
        <header className="paPrintHeader">
          <div className="paPrintBrand">
            <img src={pgLogo} alt="PG Logo" style={{ width: 44, height: 44, objectFit: 'contain' }} />
            <div>
              <p className="eyebrow" style={{ color: 'var(--nb-accent)' }}>
                PG SHIPMANAGEMENT · PLAN APPROVAL REGISTER
              </p>
              <h1>Plan Approval Status</h1>
            </div>
          </div>
          <div className="paPrintRef">
            <div>
              <strong>{activeProject.name}</strong> ({activeProject.code})
            </div>
            <div>Generated: {format(new Date(), 'yyyy-MM-dd HH:mm')}</div>
          </div>
        </header>

        <div className="paPrintBanner">
          <span>
            Scope: {statusFilters.size > 0 ? Array.from(statusFilters).join(' + ') : 'All Drawings'}
            {disciplineFilter ? ` · ${disciplineFilter}` : ''}
          </span>
          <span>
            Count: {filteredDrawings.length} / {drawings.length} · Approved: {kpiStats.approved}
          </span>
        </div>

        <table className="paPrintTable">
          <thead>
            <tr>
              <th>ID</th>
              <th>Code</th>
              <th>Ver</th>
              <th>Rd</th>
              <th>Discipline</th>
              <th>Drawing Title</th>
              <th>Deadline</th>
              <th>Status</th>
              <th>Open / Total</th>
            </tr>
          </thead>
          <tbody>
            {filteredDrawings.map((d) => (
              <tr key={d.id}>
                <td className="nbMono">{d.customId}</td>
                <td className="nbMono">{d.drawingNo}</td>
                <td>{d.version || '0'}</td>
                <td>{d.currentRound}</td>
                <td>{d.discipline}</td>
                <td>{d.title}</td>
                <td>{d.reviewDeadline ? format(new Date(d.reviewDeadline), 'MM-dd') : '—'}</td>
                <td>{d.status}</td>
                <td>
                  {d.manualOpenCommentsCount} / {d.manualCommentsCount}
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      </section>
    </>
  );
}
