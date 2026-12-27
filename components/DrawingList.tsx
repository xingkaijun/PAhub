import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { flushSync } from 'react-dom';
import { drawingMatchesSearch } from '../lib/drawing-search';
import { recallView, rememberView } from '../lib/view-memory';
import { describeMisses, matchesAssignee, resolveDrawings, resolveReviewers, splitTokens } from '../lib/command-targets';
import { Check,
  FileUp,
  FilterX,
  Layers,
  Lock,
  Printer,
  Search,
  Trash2,
  X,
} from 'lucide-react';
import { differenceInDays } from 'date-fns';
import { useStore } from '../store';
import { Drawing, DrawingStatus } from '../types';
import { DrawingRow } from './DrawingRow';
import { CommandBar } from './CommandBar';
import { DrawingDetailDrawer } from './DrawingDetailDrawer';
import { BuilderRepliesImport, type BuilderRepliesImportHandle } from './BuilderRepliesImport';
import { AdminLoginDialog } from './AdminLoginDialog';
import { DirectoryPicker } from './DirectoryPicker';
import { parseBulkLoadText } from '../lib/bulk-load';
import { findBulkDuplicateCustomIds } from '../lib/drawing-id';
import { displayedAssignees } from '../lib/assignee-display';
import { safeFormatDate, toValidDate } from '../lib/date';
import { reviewDeadlineDateKey, reviewDeadlineDays } from '../lib/deadline';
import { projectsApi } from '../services/api/projectsApi';
import { WorkbenchCard, WorkbenchCardGrid } from './nbins/WorkbenchCard';
import { WorkspaceDialog } from './nbins/WorkspaceDialog';
import { Pagination } from './nbins/Pagination';
import { EmptyState } from './nbins/EmptyState';
import { CountUp } from './nbins/motion';
import { useToast } from './nbins/Toast';

const ADMIN_REQUIRED = 'Administrator permission required';

const getReviewDeadlineDays = (drawing: Drawing): number | null => reviewDeadlineDays(drawing.reviewDeadline);

const getLastStatusDate = (drawing: Drawing): Date | null => {
  const changes = (drawing.statusHistory || []).filter(h => h.content.includes('Status:'));
  if (changes.length === 0) return null;
  return toValidDate(changes[changes.length - 1].createdAt);
};

export const DrawingList: React.FC = () => {
  const toast = useToast();
  const session = useStore(state => state.session);
  const can = useStore(state => state.can);
  const {
    activeProjectId,
    data,
    updateDrawing,
    bulkImportDrawings,
    deleteDrawing,
    addRemark,
    toggleRemarkStatus,
    resetAllAssignees,
    filterQuery,
    setFilterQuery,
    isEditMode,
    reviewTracker,
    batchUpdateDrawings,
    applyBulkChange,
    undoBulkChange,
    clearBulkUndo,
    bulkUndo,
    bulkBusy,
    loadReviewTracker,
    toggleAssigneeDone,
    pcfPresence,
  } = useStore();

  const [expandedRows, setExpandedRows] = useState<Set<string>>(() => new Set<string>());
  const savedView = () => recallView('inventory.' + (activeProjectId || ''), { discipline: null as string | null, statuses: [] as string[], days: 'none' as 'none' | 'asc' | 'desc', lastChange: 'none' as 'none' | 'asc' | 'desc' });
  const [disciplineFilter, setDisciplineFilter] = useState<string | null>(() => savedView().discipline);
  const [statusFilters, setStatusFilters] = useState<Set<string>>(() => new Set<string>(savedView().statuses));
  const [daysSortDirection, setDaysSortDirection] = useState<'none' | 'asc' | 'desc'>(() => savedView().days);
  const [lastChangeSortDirection, setLastChangeSortDirection] = useState<'none' | 'asc' | 'desc'>(() => savedView().lastChange);
  const viewProject = useRef(activeProjectId);
  useEffect(() => {
    if (viewProject.current !== activeProjectId) return; // the project-switch effect restores first
    rememberView('inventory.' + (activeProjectId || ''), { discipline: disciplineFilter, statuses: [...statusFilters], days: daysSortDirection, lastChange: lastChangeSortDirection });
  }, [activeProjectId, disciplineFilter, statusFilters, daysSortDirection, lastChangeSortDirection]);

  const [page, setPage] = useState(1);
  const [pageSize, setPageSize] = useState(50);
  const [selectedIds, setSelectedIds] = useState<Set<string>>(() => new Set<string>());
  const [flashingIds, setFlashingIds] = useState<Set<string>>(() => new Set<string>());
  const [activeDrawingId, setActiveDrawingId] = useState<string | null>(null);

  const [showImportModal, setShowImportModal] = useState(false);
  const [showTeamSetupModal, setShowTeamSetupModal] = useState(false);
  const [showAdminLogin, setShowAdminLogin] = useState(false);
  const [importText, setImportText] = useState('');
  const [bulkLoadError, setBulkLoadError] = useState('');
  const [teamSetupError, setTeamSetupError] = useState('');
  const builderRepliesImport = useRef<BuilderRepliesImportHandle>(null);

  const kjx = session?.mode === 'kjx';
  const canWrite = !kjx || can('drawing.update');
  const project = data.projects.find(p => p.id === activeProjectId);

  const reviewers = useMemo(
    () =>
      (project?.conf?.reviewers || data.settings.reviewers).filter(r => {
        const id = typeof r === 'string' ? r : r.id;
        const name = typeof r === 'string' ? r : r.name;
        return id !== '__approved__' && !id.startsWith('__') && name.toLowerCase() !== 'approved marker';
      }),
    [project?.conf?.reviewers, data.settings.reviewers]
  );

  const effectiveReviewers = useMemo(
    () =>
      kjx
        ? [
            ...reviewers,
            ...Object.entries(project?.assigneeNames || {})
              .filter(([id]) => !reviewers.some(person => (typeof person === 'string' ? person : person.id) === id))
              .map(([id, name]) => ({ id, name })),
          ]
        : reviewers,
    [kjx, reviewers, project?.assigneeNames]
  );
  const reviewerNameOf = useMemo(() => {
    const names = new Map(effectiveReviewers.map(r => (typeof r === 'string' ? [r, r] : [r.id, r.name]) as [string, string]));
    return (assignee: string) => names.get(assignee);
  }, [effectiveReviewers]);

  // Initialize defaultAssignees when Team Setup opens
  useEffect(() => {
    if (showTeamSetupModal && project) {
      const disciplineDefaults = project.conf?.disciplineDefaults || {};
      const currentDefaultAssignees = project.conf?.defaultAssignees || {};
      let needsUpdate = false;
      const updatedAssignees = { ...currentDefaultAssignees };

      Object.keys(disciplineDefaults).forEach(discipline => {
        const defaultLead = disciplineDefaults[discipline];
        if (defaultLead && defaultLead.trim() !== '') {
          if (!updatedAssignees[discipline]) {
            updatedAssignees[discipline] = [defaultLead];
            needsUpdate = true;
          } else if (!updatedAssignees[discipline].includes(defaultLead)) {
            updatedAssignees[discipline] = [...updatedAssignees[discipline], defaultLead];
            needsUpdate = true;
          }
        }
      });

      if (needsUpdate) {
        useStore.getState().updateProjectConfig(project.id, {
          defaultAssignees: updatedAssignees,
        });
      }
    }
  }, [showTeamSetupModal, project?.id]);

  useEffect(() => {
    if (activeProjectId) {
      loadReviewTracker(activeProjectId);
    }
  }, [activeProjectId, loadReviewTracker]);

  useEffect(() => {
    setSelectedIds(new Set());
    setActiveDrawingId(null);
    if (viewProject.current !== activeProjectId) {
      viewProject.current = activeProjectId;
      const view = savedView();
      setDisciplineFilter(view.discipline);
      setStatusFilters(new Set(view.statuses));
      setDaysSortDirection(view.days);
      setLastChangeSortDirection(view.lastChange);
    }
  }, [activeProjectId]);

  const flashDrawings = useCallback((ids: string[]) => {
    if (ids.length === 0) return;
    setFlashingIds(new Set(ids));
    window.setTimeout(() => {
      setFlashingIds(new Set());
    }, 1650);
  }, []);

  const derivedDisciplines = useMemo(() => {
    if (!project || !project.drawings) return [];
    return Array.from(new Set(project.drawings.map(d => d.discipline))).filter(Boolean).sort();
  }, [project]);

  const matchesSearchQuery = useCallback(
    (d: Drawing) => {
      if (!filterQuery) return true;
      // Commands typed into the box (@name add:...) are not searches.
      if (/^@[^\s]+\s+(add|rm)[:：]/i.test(filterQuery.trim())) return true;
      return drawingMatchesSearch(d, filterQuery, reviewerNameOf);
    },
    [filterQuery, reviewerNameOf]
  );

  const isReadyDrawing = useCallback(
    (d: Drawing) => {
      if (d.status !== 'Reviewing' || !d.assignees || d.assignees.length === 0) {
        return false;
      }
      const trackerEntry = reviewTracker[d.id] || {};
      return d.assignees.every(a => trackerEntry[a]?.done);
    },
    [reviewTracker]
  );

  const matchesStatusFilter = useCallback(
    (d: Drawing, filter: string) => {
      const overdueDays = getReviewDeadlineDays(d);
      const isOverdue = d.status === 'Reviewing' && overdueDays !== null && overdueDays < 0;
      const isWarning = d.status === 'Reviewing' && overdueDays !== null && overdueDays >= 0 && overdueDays <= 3;
      if (filter === 'Overdue') return isOverdue;
      if (filter === 'Warning') return isWarning;
      if (filter === '1W Change') {
        if (!d.statusHistory || d.statusHistory.length === 0) return false;
        const lastRecord = toValidDate(d.statusHistory[d.statusHistory.length - 1].createdAt);
        return lastRecord ? differenceInDays(new Date(), lastRecord) <= 7 : false;
      }
      if (filter === 'Ready') return isReadyDrawing(d);

      return d.status === filter;
    },
    [isReadyDrawing]
  );

  const drawings = project?.drawings || [];

  const searchScopedDrawings = useMemo(
    () =>
      drawings.filter(d => {
        if (!matchesSearchQuery(d)) return false;
        if (disciplineFilter && d.discipline !== disciplineFilter) return false;
        return true;
      }),
    [drawings, matchesSearchQuery, disciplineFilter]
  );

  const filteredDrawings = useMemo(() => {
    let list =
      statusFilters.size === 0
        ? searchScopedDrawings
        : searchScopedDrawings.filter(d => {
            const filters = Array.from(statusFilters);
            return filters.every(filter => matchesStatusFilter(d, filter));
          });

    if (daysSortDirection !== 'none') {
      list = [...list].sort((a, b) => {
        const da = getReviewDeadlineDays(a) ?? Number.POSITIVE_INFINITY;
        const db = getReviewDeadlineDays(b) ?? Number.POSITIVE_INFINITY;
        const diff = da - db;
        if (diff !== 0) return daysSortDirection === 'asc' ? diff : -diff;
        return a.customId.localeCompare(b.customId);
      });
    } else if (lastChangeSortDirection !== 'none') {
      list = [...list].sort((a, b) => {
        const dateA = getLastStatusDate(a)?.getTime() ?? 0;
        const dateB = getLastStatusDate(b)?.getTime() ?? 0;
        const diff = dateA - dateB;
        if (diff !== 0) return lastChangeSortDirection === 'asc' ? diff : -diff;
        return a.customId.localeCompare(b.customId);
      });
    }

    return list;
  }, [searchScopedDrawings, statusFilters, matchesStatusFilter, daysSortDirection, lastChangeSortDirection]);

  // Project-wide KPI stats
  const kpiStats = useMemo(() => {
    const total = drawings.length;
    const reviewing = drawings.filter(d => d.status === 'Reviewing').length;
    const waiting = drawings.filter(d => d.status === 'Waiting Reply').length;
    const approved = drawings.filter(d => d.status === 'Approved').length;
    const overdue = drawings.filter(d => matchesStatusFilter(d, 'Overdue')).length;
    const openComments = drawings.reduce((sum, d) => sum + (d.manualOpenCommentsCount || 0), 0);
    const openDrawingCount = drawings.filter(d => (d.manualOpenCommentsCount || 0) > 0).length;
    const changes1w = drawings.filter(d => matchesStatusFilter(d, '1W Change')).length;
    const pending = drawings.filter(d => d.status === 'Pending').length;
    const ready = drawings.filter(d => isReadyDrawing(d)).length;
    const warning = drawings.filter(d => matchesStatusFilter(d, 'Warning')).length;
    const completionRatio = total > 0 ? approved / total : 0;
    const byDiscipline = derivedDisciplines
      .map(name => ({
        name,
        count: drawings.filter(d => d.discipline === name).length,
      }))
      .filter(d => d.count > 0);
    return { total, reviewing, waiting, approved, overdue, openComments, openDrawingCount, changes1w, pending, ready, warning, completionRatio, byDiscipline };
  }, [drawings, derivedDisciplines, matchesStatusFilter, isReadyDrawing]);

  const progressCount = useMemo(
    () =>
      searchScopedDrawings.filter(
        d => d.status === 'Reviewing' || d.status === 'Waiting Reply' || d.status === 'Approved'
      ).length,
    [searchScopedDrawings]
  );

  useEffect(() => {
    setPage(1);
  }, [filterQuery, disciplineFilter, statusFilters, daysSortDirection, lastChangeSortDirection, pageSize]);

  const selectedVisibleDrawings = useMemo(
    () => selectedIds.size ? filteredDrawings.filter(d => selectedIds.has(d.id)) : [],
    [filteredDrawings, selectedIds]
  );
  const hiddenSelectedCount = selectedIds.size - selectedVisibleDrawings.length;
  const [printing, setPrinting] = useState(false);
  useEffect(() => {
    const prepare = () => flushSync(() => setPrinting(true));
    const finish = () => setPrinting(false);
    window.addEventListener('beforeprint', prepare);
    window.addEventListener('afterprint', finish);
    return () => {
      window.removeEventListener('beforeprint', prepare);
      window.removeEventListener('afterprint', finish);
    };
  }, []);

  const totalPages = Math.max(1, Math.ceil(filteredDrawings.length / pageSize));
  const safePage = Math.min(page, totalPages);
  const startIdx = (safePage - 1) * pageSize;
  const paginatedDrawings = useMemo(
    () => filteredDrawings.slice(startIdx, startIdx + pageSize),
    [filteredDrawings, startIdx, pageSize]
  );

  const toggleStatusFilter = (token: string) => {
    setStatusFilters(prev => {
      const next = new Set(prev);
      if (next.has(token)) next.delete(token);
      else next.add(token);
      return next;
    });
  };

  const toggleSingleCardFilter = (token: string) => {
    setStatusFilters(prev => {
      if (prev.size === 1 && prev.has(token)) return new Set();
      return new Set([token]);
    });
  };

  const resetAllFilters = useCallback(() => {
    setFilterQuery('');
    setDisciplineFilter(null);
    setStatusFilters(new Set());
    setDaysSortDirection('none');
    setLastChangeSortDirection('none');
  }, [setFilterQuery]);

  const handleToggleExpand = useCallback((id: string) => {
    setExpandedRows(prev => {
      const next = new Set(prev);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });
  }, []);

  const allVisibleSelected =
    paginatedDrawings.length > 0 && paginatedDrawings.every(d => selectedIds.has(d.id));

  const toggleSelectAllVisible = () => {
    setSelectedIds(prev => {
      const next = new Set(prev);
      if (allVisibleSelected) {
        paginatedDrawings.forEach(d => next.delete(d.id));
      } else {
        paginatedDrawings.forEach(d => next.add(d.id));
      }
      return next;
    });
  };

  const toggleRowSelect = useCallback((drawingId: string) => {
    setSelectedIds(prev => {
      const next = new Set(prev);
      if (next.has(drawingId)) next.delete(drawingId);
      else next.add(drawingId);
      return next;
    });
  }, []);

  const applyBatchSelectionStatus = async (status: DrawingStatus) => {
    if (!isEditMode || !canWrite) {
      toast.error(ADMIN_REQUIRED);
      return;
    }
    // Only rows the user can see right now: a filter change must not carry hidden rows into a batch.
    const hidden = hiddenSelectedCount;
    const targets = selectedVisibleDrawings.filter(d => d.status !== status).map(d => d.id);
    if (targets.length === 0) {
      const reasons = [
        selectedVisibleDrawings.length && `${selectedVisibleDrawings.length} already ${status}`,
        hidden && `${hidden} hidden by filters`,
      ].filter(Boolean);
      toast.info(`Nothing changed: ${reasons.join(', ')}.`);
      return;
    }
    const warning = status === 'Waiting Reply'
      ? '\n\nThis does not create the builder PCF archive. To send drawings to the shipyard, use Send All in Review Tracker.'
      : '';
    if (!window.confirm(`Move ${targets.length} drawing(s) to ${status}? This saves the status to the server immediately.` + (hidden ? `\n${hidden} selected drawing(s) hidden by filters will be left as they are.` : '') + warning)) return;
    try {
      const changed = await applyBulkChange(`Moved ${targets.length} drawing(s) to ${status}`, targets.map(id => ({ id, changes: { status } })));
      if (!changed) return;
      flashDrawings(targets);
      setSelectedIds(previous => {
        const remaining = new Set(previous);
        for (const id of targets) remaining.delete(id);
        return remaining;
      });
      toast.success(`Moved ${changed} drawing(s) to ${status}. Use Undo in the selection bar to reverse it.`);
    } catch (error) { toast.error(error, 'Bulk status change failed.'); }
  };

  const parsedBulk = useMemo(() => parseBulkLoadText(importText), [importText]);
  const bulkDuplicates = useMemo(
    () => findBulkDuplicateCustomIds(drawings, parsedBulk.rows),
    [drawings, parsedBulk.rows]
  );
  const hasBulkDuplicates =
    bulkDuplicates.duplicateInExisting.length > 0 || bulkDuplicates.duplicateInBatch.length > 0;
  const bulkDuplicateMessage = useMemo(() => {
    const parts: string[] = [];
    if (bulkDuplicates.duplicateInExisting.length > 0) {
      parts.push(
        `Duplicate ID(s) already exist in this project: ${bulkDuplicates.duplicateInExisting.join(', ')}.`
      );
    }
    if (bulkDuplicates.duplicateInBatch.length > 0) {
      parts.push(
        `Duplicate ID(s) found within pasted lines: ${bulkDuplicates.duplicateInBatch.join(', ')}.`
      );
    }
    return parts.join(' ');
  }, [bulkDuplicates]);

  const handleBulkImport = () => {
    const { rows, skipped } = parsedBulk;
    if (rows.length === 0) {
      // Keep the dialog open: the global toast viewport sits under the native
      // modal top layer, so report an all-invalid paste inline instead.
      setBulkLoadError(
        skipped.length > 0
          ? `No valid rows found. ${skipped.length} line(s) need 4 columns (ID, Drawing No., Discipline, Title).`
          : 'Paste at least one line with 4 columns (ID, Drawing No., Discipline, Title).'
      );
      return;
    }
    if (hasBulkDuplicates) {
      setBulkLoadError(bulkDuplicateMessage);
      return;
    }
    const newDrawings: any[] = rows.map(row => ({
      ...row,
      assignees: [],
      status: 'Pending',
      version: '0',
    }));
    if (skipped.length > 0) {
      toast.info(
        `${skipped.length} line(s) skipped: need 4 columns (ID, Drawing No., Discipline, Title).`
      );
    }
    bulkImportDrawings(newDrawings);
    setImportText('');
    setBulkLoadError('');
    setShowImportModal(false);
    toast.success(`Loaded ${newDrawings.length} drawing(s) into Inventory.`);
  };

  const activeDrawing = useMemo(
    () => drawings.find(d => d.id === activeDrawingId) || null,
    [drawings, activeDrawingId]
  );

  const activeDrawerIdx = useMemo(
    () => (activeDrawing ? filteredDrawings.findIndex(d => d.id === activeDrawing.id) : -1),
    [activeDrawing, filteredDrawings]
  );

  if (!project) {
    return (
      <div className="paEmptyProject">
        <div className="paEmptyProjectIcon">
          <Layers size={28} />
        </div>
        <p className="eyebrow">Fleet Entry Required</p>
        <p style={{ marginTop: 6, color: 'var(--nb-muted-1)', fontSize: 12 }}>
          Select a vessel project from the top bar or access hall to inspect its drawing inventory.
        </p>
      </div>
    );
  }

  const hasActiveFilters =
    Boolean(filterQuery) ||
    Boolean(disciplineFilter) ||
    statusFilters.size > 0 ||
    daysSortDirection !== 'none' ||
    lastChangeSortDirection !== 'none';

  return (
    <>
      <div
        data-drawing-list-root="true"
        className="paInventoryScreen no-print"
        onDragOver={e => {
          const files = Array.from<File>(e.dataTransfer.files || []);
          if (files.some(file => /\.(zip|html?)$/i.test(file.name))) e.preventDefault();
        }}
        onDrop={e => {
          const files = Array.from<File>(e.dataTransfer.files || []).filter(file =>
            /\.(zip|html?)$/i.test(file.name)
          );
          if (!files.length) return;
          e.preventDefault();
          if (!isEditMode) {
            toast.error(ADMIN_REQUIRED);
            return;
          }
          builderRepliesImport.current?.openWithFiles(files);
        }}
      >
        {/* Editorial Hero */}
        <header className="hero nbRise">
          <div className="heroMain">
            <p className="eyebrow">
              {project.conf?.displayName ? `${project.conf.displayName} · ` : ''}
              ROUND A {project.conf?.roundACycle ?? 10}D · OTHER {project.conf?.otherRoundsCycle ?? 5}D
            </p>
            <h2>
              Drawing <em>Inventory</em>
            </h2>
            <p className="heroProject">
              {project.name} — Plan approval register, PCF telemetry &amp; terminal batch control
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

            <button type="button" className="nbButton" onClick={() => window.print()}>
              <Printer size={13} />
              Print List
            </button>

            {(!kjx || can('bulk.import')) && (
              <button
                type="button"
                className="nbButton nbButton--primary"
                disabled={!can('bulk.import')}
                title={!can('bulk.import') ? ADMIN_REQUIRED : 'Import drawings in bulk'}
                onClick={() => {
                  if (!can('bulk.import')) return;
                  setBulkLoadError('');
                  setShowImportModal(true);
                }}
              >
                <FileUp size={13} />
                Bulk Load
              </button>
            )}
          </div>
        </header>

        {/* KPI Workbench Cards */}
        <WorkbenchCardGrid label="Inventory Summary" className="paKpiGrid">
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
              <b>{kpiStats.approved}</b> approved · Round A {project.conf?.roundACycle ?? 10}d
            </div>
          </WorkbenchCard>

          <WorkbenchCard
            index={1}
            title="Disciplines"
            tone="accent"
            hint="Click a discipline chip to scope the register"
          >
            <div className="disciplineChips">
              {kpiStats.byDiscipline.map(disc => {
                const isOn = disciplineFilter === disc.name;
                return (
                  <button
                    key={disc.name}
                    type="button"
                    className={`disciplineChip disciplineChip--btn${isOn ? ' isActive' : ''}`}
                    onClick={() => setDisciplineFilter(prev => (prev === disc.name ? null : disc.name))}
                  >
                    {disc.name} <b>{disc.count}</b>
                  </button>
                );
              })}
              {kpiStats.byDiscipline.length === 0 && (
                <span style={{ fontSize: 11, color: 'var(--nb-muted-1)' }}>No disciplines yet</span>
              )}
            </div>
          </WorkbenchCard>

          <div className="paStatusCluster" role="group" aria-label="Stage mix">
            {[
              { label: 'Reviewing', value: kpiStats.reviewing, token: 'Reviewing', tone: 'orange' },
              { label: 'Waiting Yard', value: kpiStats.waiting, token: 'Waiting Reply', tone: 'info' },
              { label: 'Approved', value: kpiStats.approved, token: 'Approved', tone: 'success' },
              { label: 'Overdue', value: kpiStats.overdue, token: 'Overdue', tone: 'danger' },
            ].map(item => (
              <button
                key={item.token}
                type="button"
                className={`paMiniStat paMiniStat--${item.tone}${statusFilters.size === 1 && statusFilters.has(item.token) ? ' isActive' : ''}`}
                aria-pressed={statusFilters.size === 1 && statusFilters.has(item.token)}
                onClick={() => toggleSingleCardFilter(item.token)}
              >
                <span className="paMiniStatLabel">{item.label}</span>
                <span className="paMiniStatValue"><CountUp value={item.value} /></span>
              </button>
            ))}
          </div>

          <WorkbenchCard
            index={2}
            title="Open Comments"
            value={kpiStats.openComments}
            hint="Manual open comments across the project"
          >
            <div className="nbCaption">
              <b>{kpiStats.openDrawingCount}</b> drawings affected
            </div>
          </WorkbenchCard>

          <WorkbenchCard
            index={3}
            title="1W Change"
            value={kpiStats.changes1w}
            tone="accent"
            active={statusFilters.size === 1 && statusFilters.has('1W Change')}
            onClick={() => toggleSingleCardFilter('1W Change')}
          >
            <div className="nbCaption">
              <b>{progressCount}</b> in progress
            </div>
          </WorkbenchCard>

          <WorkbenchCard
            index={4}
            title="Pending"
            value={kpiStats.pending}
            active={statusFilters.size === 1 && statusFilters.has('Pending')}
            onClick={() => toggleSingleCardFilter('Pending')}
          >
            <div className="nbCaption">
              <b>{kpiStats.ready}</b> ready · {kpiStats.warning} warning
            </div>
          </WorkbenchCard>
        </WorkbenchCardGrid>

        {/* PAhub Command Terminal */}
        <CommandBar onFlashDrawings={flashDrawings} onResetFilters={resetAllFilters} />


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
                  onChange={e => setFilterQuery(e.target.value)}
                  onKeyDown={async e => {
                    if (e.key !== 'Enter') return;
                    const query = filterQuery.trim();
                    // Any non-space name, so Chinese names work too.
                    const match = query.match(/^@(\S+)\s+(add|rm)[:：](.+)$/i);
                    if (!match) return;
                    e.preventDefault();
                    if (!isEditMode) {
                      toast.error(ADMIN_REQUIRED);
                      return;
                    }
                    if (!project) return;
                    const action = match[2].toLowerCase();
                    const { found, missing, ambiguous } = resolveDrawings(project.drawings, splitTokens(match[3]));
                    const updates: { id: string; changes: Partial<Drawing> }[] = [];
                    let label = match[1];
                    if (action === 'add') {
                      const { values, unknown } = resolveReviewers([match[1]], effectiveReviewers, kjx);
                      if (unknown.length) {
                        toast.error(`${match[1]} is not on this project's reviewer list. Add them in Settings first.`);
                        return;
                      }
                      const value = values[0];
                      label = reviewerNameOf(value) || value;
                      for (const d of found) if (!(d.assignees || []).includes(value)) updates.push({ id: d.id, changes: { assignees: [...(d.assignees || []), value] } });
                    } else {
                      for (const d of found) {
                        const next = (d.assignees || []).filter(a => !matchesAssignee(a, match[1], effectiveReviewers));
                        if (next.length !== (d.assignees || []).length) updates.push({ id: d.id, changes: { assignees: next } });
                      }
                    }
                    const misses = describeMisses(missing, ambiguous);
                    if (updates.length > 0) {
                      try {
                        await applyBulkChange(`${action === 'add' ? 'Added' : 'Removed'} ${label} on ${updates.length} drawing(s)`, updates);
                      } catch (error) { toast.error(error, 'Reviewer assignment failed.'); return; }
                      flashDrawings(updates.map(u => u.id));
                      setFilterQuery('');
                      if (misses) toast.error(`Updated ${label} on ${updates.length} drawing(s); ${misses}.`);
                      else toast.success(`Updated ${label} on ${updates.length} drawing(s).`);
                    } else {
                      toast.error(misses ? `Nothing changed; ${misses}.` : 'Nothing changed.');
                    }
                  }}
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

              {hasActiveFilters && (
                <button type="button" className="nbLinkButton" onClick={resetAllFilters}>
                  <FilterX size={12} style={{ verticalAlign: 'middle', marginRight: 3 }} />
                  Reset Filters
                </button>
              )}
            </div>

            <div className="dashboardToolsActions">
              {activeProjectId && (!kjx || can('builder.import_reply')) && (
                <BuilderRepliesImport ref={builderRepliesImport} projectId={activeProjectId} />
              )}

              {(!kjx || can('team.setup')) && (
                <button
                  type="button"
                  className="nbButton"
                  disabled={!can('team.setup')}
                  title={!can('team.setup') ? ADMIN_REQUIRED : 'Configure default discipline reviewers'}
                  onClick={() => {
                    if (!can('team.setup')) return;
                    setTeamSetupError('');
                    setShowTeamSetupModal(true);
                  }}
                >
                  <Layers size={13} />
                  Team Setup
                </button>
              )}

              {!kjx && !isEditMode && (
                <button
                  type="button"
                  className="nbButton"
                  onClick={() => setShowAdminLogin(true)}
                  title={ADMIN_REQUIRED}
                >
                  <Lock size={13} />
                  Admin Sign-in
                </button>
              )}
            </div>
          </div>

          {bulkUndo && bulkUndo.projectId === activeProjectId && (
            <div className="nbSelectionBar" role="status" aria-label="Last bulk change">
              <div className="nbSelectionBar__left">
                <span>{bulkUndo.label}</span>
              </div>
              <div className="nbSelectionBar__actions">
                <button
                  type="button"
                  className="nbButton"
                  disabled={!isEditMode || !canWrite || bulkBusy}
                  onClick={async () => {
                    try {
                      const n = await undoBulkChange();
                      if (n) { flashDrawings(bulkUndo.before.map(b => b.id)); toast.success(`Undid the change on ${n} drawing(s).`); }
                    } catch (error) { toast.error(error, 'Bulk undo failed.'); }
                  }}
                >
                  Undo
                </button>
                <button type="button" className="nbButton" onClick={clearBulkUndo} aria-label="Dismiss">
                  ×
                </button>
              </div>
            </div>
          )}
          {selectedIds.size > 0 && (
            <div className="nbSelectionBar" role="region" aria-label="Batch selection actions">
              <div className="nbSelectionBar__left">
                <span>
                  {selectedIds.size} drawing(s) selected
                  {hiddenSelectedCount ? ` · ${hiddenSelectedCount} hidden by filters (not affected)` : ''}
                </span>
              </div>
              <div className="nbSelectionBar__actions">
                <button
                  type="button"
                  className="nbButton"
                  disabled={!isEditMode || !canWrite || bulkBusy}
                  onClick={() => applyBatchSelectionStatus('Reviewing')}
                >
                  Set Reviewing
                </button>
                <button
                  type="button"
                  className="nbButton"
                  disabled={!isEditMode || !canWrite || bulkBusy}
                  onClick={() => applyBatchSelectionStatus('Waiting Reply')}
                >
                  Set Waiting
                </button>
                <button
                  type="button"
                  className="nbButton nbButton--primary"
                  disabled={!isEditMode || !canWrite || bulkBusy}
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
                title={
                  drawings.length === 0
                    ? 'No drawings registered in this project'
                    : 'No drawings match the current filters'
                }
                description={
                  drawings.length === 0
                    ? 'Use Bulk Load to import drawings into this vessel register.'
                    : 'Adjust the search keyword, discipline chip, or stage filter pills to view matching drawings.'
                }
                actionLabel={hasActiveFilters ? 'Reset All Filters' : undefined}
                onAction={hasActiveFilters ? resetAllFilters : undefined}
              />
            ) : (
              <table className="dashboardTable paTable">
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
                        title="Sort by last change date"
                        onClick={() => {
                          setLastChangeSortDirection(prev =>
                            prev === 'asc' ? 'desc' : prev === 'desc' ? 'none' : 'asc'
                          );
                          setDaysSortDirection('none');
                        }}
                      >
                        Last Chg{' '}
                        {lastChangeSortDirection === 'asc'
                          ? '↑'
                          : lastChangeSortDirection === 'desc'
                            ? '↓'
                            : '↕'}
                      </button>
                    </th>
                    <th className="paColWait">Wait</th>
                    <th className="paColDeadline">Deadline</th>
                    <th className="paColDays">
                      <button
                        type="button"
                        className="paSortBtn"
                        title="Sort by days to deadline"
                        onClick={() => {
                          setDaysSortDirection(prev =>
                            prev === 'asc' ? 'desc' : prev === 'desc' ? 'none' : 'asc'
                          );
                          setLastChangeSortDirection('none');
                        }}
                      >
                        Days{' '}
                        {daysSortDirection === 'asc'
                          ? '↑'
                          : daysSortDirection === 'desc'
                            ? '↓'
                            : '↕'}
                      </button>
                    </th>
                    <th className="paColAssignees">Assignees</th>
                    <th className="paColStatus">Status</th>
                    <th className="paColCmt">Total</th>
                    <th className="paColOpen">Open</th>
                    <th className="paColActions" aria-label="Actions" />
                  </tr>
                </thead>
                <tbody>
                  {paginatedDrawings.map(drawing => (
                    <DrawingRow
                      key={drawing.id}
                      drawing={drawing}
                      activeProjectId={activeProjectId!}
                      isExpanded={expandedRows.has(drawing.id)}
                      onToggleExpand={handleToggleExpand}
                      updateDrawing={updateDrawing}
                      deleteDrawing={deleteDrawing}
                      toggleRemarkStatus={toggleRemarkStatus}
                      reviewers={effectiveReviewers}
                      derivedDisciplines={derivedDisciplines}
                      isSelected={selectedIds.has(drawing.id) || activeDrawingId === drawing.id}
                      isFlashing={flashingIds.has(drawing.id)}
                      isCheckedRow={selectedIds.has(drawing.id)}
                      onToggleSelectRow={toggleRowSelect}
                      onOpenDrawer={setActiveDrawingId}
                      isReady={isReadyDrawing(drawing)}
                    />
                  ))}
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
            pageSizeOptions={[15, 25, 50, 100]}
            onPageChange={setPage}
            onPageSizeChange={size => {
              setPageSize(size);
              setPage(1);
            }}
            label="Inventory table pagination"
          />
        </section>
      </div>

      {/* Warm-Paper Slide-Over Detail Drawer */}
      <DrawingDetailDrawer
        drawing={activeDrawing}
        drawings={drawings}
        activeProjectId={activeProjectId || ''}
        reviewers={effectiveReviewers}
        disciplines={derivedDisciplines}
        trackerEntry={activeDrawing ? reviewTracker[activeDrawing.id] || {} : {}}
        pcfOnline={activeDrawing ? pcfPresence[activeDrawing.id] || 0 : 0}
        isEditMode={isEditMode}
        canWrite={canWrite}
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
        onUpdate={updateDrawing}
        onAddRemark={addRemark}
        onToggleRemark={toggleRemarkStatus}
        onToggleTrackerDone={toggleAssigneeDone}
      />

      {/* Native <dialog> Modals */}
      {!kjx && <AdminLoginDialog open={showAdminLogin} onClose={() => setShowAdminLogin(false)} />}

      {showImportModal && (
        <WorkspaceDialog
          eyebrow="Inventory Intake"
          title="Bulk Load Drawings"
          wide
          onClose={() => setShowImportModal(false)}
          actions={
            <button
              type="button"
              className="nbButton nbButton--primary"
              disabled={parsedBulk.rows.length === 0 || hasBulkDuplicates}
              onClick={handleBulkImport}
            >
              <FileUp size={13} />
              Load {parsedBulk.rows.length} Drawing(s)
            </button>
          }
        >
          <p style={{ color: 'var(--nb-muted-1)', lineHeight: 1.5 }}>
            Paste tab- or comma-separated lines with 4 columns:{' '}
            <code className="nbMono">ID, Drawing No., Discipline, Title</code>.
          </p>
          {(() => {
            const invalidPaste =
              importText.trim() !== '' && parsedBulk.rows.length === 0 && parsedBulk.skipped.length > 0;
            const message = bulkLoadError
              ? bulkLoadError
              : hasBulkDuplicates
                ? bulkDuplicateMessage
                : invalidPaste
                  ? `No valid rows yet. ${parsedBulk.skipped.length} line(s) need 4 columns (ID, Drawing No., Discipline, Title).`
                  : '';
            return message ? (
              <p role="alert" className="alert error paDialogAlert">
                {message}
              </p>
            ) : null;
          })()}
          <textarea
            className="nbTextarea"
            rows={8}
            style={{ fontFamily: 'var(--nb-mono)', fontSize: 11.5 }}
            value={importText}
            onChange={e => {
              setImportText(e.target.value);
              if (bulkLoadError) setBulkLoadError('');
            }}
            placeholder="001, PG-VLEC-H2684-01, Hull, General Arrangement Plan"
          />
          <div className="nbInline" style={{ justifyContent: 'space-between' }}>
            <span className="nbTag nbTag--accent">Parsed: {parsedBulk.rows.length} valid</span>
            {parsedBulk.headerSkipped && <span className="nbTag">Header row ignored</span>}
            {parsedBulk.skipped.length > 0 && (
              <span className="statusBadge statusBadge--warn">
                Skipped: {parsedBulk.skipped.length}
              </span>
            )}
          </div>
        </WorkspaceDialog>
      )}

      {showTeamSetupModal && (
        <WorkspaceDialog
          eyebrow="Discipline Roster"
          title="Team Setup & Default Assignees"
          wide
          cancelLabel="Close"
          onClose={() => setShowTeamSetupModal(false)}
          actions={
            <button
              type="button"
              className="nbButton nbButton--primary"
              onClick={() => {
                if (
                  window.confirm(
                    'Apply team setup to all drawings? This will reset assignees based on discipline defaults.'
                  )
                ) {
                  resetAllAssignees();
                  setShowTeamSetupModal(false);
                  toast.success('Applied discipline defaults to all drawings.');
                }
              }}
            >
              <Layers size={13} />
              Apply & Reset All
            </button>
          }
        >
          <p style={{ color: 'var(--nb-muted-1)' }}>
            Configure default technical reviewers per discipline for quick assignment and review tracking.
          </p>

          {teamSetupError && (
            <p role="alert" className="alert error paDialogAlert">
              {teamSetupError}
            </p>
          )}

          <div className="paDialogList">
            {kjx && project && (
              <div className="paTeamMemberCard">
                <DirectoryPicker
                  label="Add project member"
                  onSelect={person =>
                    useStore.getState().updateProjectConfig(project.id, {
                      reviewers: [
                        ...project.conf.reviewers.filter(r => r.id !== person.id),
                        person,
                      ],
                    })
                  }
                />
                {project.conf.reviewers.length > 0 && (
                  <div className="paTeamMemberList">
                    <span className="nbLabel">Project members</span>
                    {project.conf.reviewers.map(person => (
                      <div key={person.id} className="paTeamMemberItem">
                        <span>{person.name}</span>
                        <button
                          type="button"
                          className="nbButton nbButton--danger"
                          aria-label={`Remove member ${person.name}`}
                          onClick={async () => {
                            if (
                              !window.confirm(
                                `Remove ${person.name} from this project and clear their drawing assignments and defaults?`
                              )
                            ) {
                              return;
                            }
                            try {
                              await projectsApi.deleteReviewer(project.id, person.id);
                              await useStore.getState().loadProject(project.id);
                              setTeamSetupError('');
                              toast.info(`Removed ${person.name} from project.`);
                            } catch (error) {
                              const message =
                                error instanceof Error && error.message.trim()
                                  ? error.message
                                  : `Unable to remove ${person.name} from the project. Please try again.`;
                              setTeamSetupError(message);
                              toast.error(message, 'Unable to remove reviewer');
                            }
                          }}
                        >
                          <Trash2 size={12} />
                          Remove member
                        </button>
                      </div>
                    ))}
                  </div>
                )}
              </div>
            )}

            {derivedDisciplines.map(discipline => {
              const currentDefaults = project?.conf?.defaultAssignees?.[discipline] || [];
              const availableReviewers = reviewers.map(r =>
                kjx ? (typeof r === 'string' ? r : r.id) : typeof r === 'string' ? r : r.name
              );

              return (
                <div key={discipline} className="paTeamRow">
                  <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center' }}>
                    <strong style={{ fontSize: 12 }}>{discipline}</strong>
                    <span className="nbTag nbTag--muted">{currentDefaults.length} assigned</span>
                  </div>

                  {kjx && (
                    <DirectoryPicker
                      discipline={discipline}
                      label={`Select ${discipline} reviewer`}
                      onSelect={person => {
                        if (!project) return;
                        const roster = [
                          ...project.conf.reviewers.filter(r => r.id !== person.id),
                          person,
                        ];
                        const assigned = project.conf.defaultAssignees?.[discipline] || [];
                        useStore.getState().updateProjectConfig(project.id, {
                          reviewers: roster,
                          defaultAssignees: {
                            ...project.conf.defaultAssignees,
                            [discipline]: [...new Set([...assigned, person.id])],
                          },
                        });
                      }}
                    />
                  )}

                  <div className="paAssigneeWrap" style={{ marginTop: 2 }}>
                    {availableReviewers.map(reviewerKey => {
                      const isSelected = currentDefaults.includes(reviewerKey);
                      const label = kjx
                        ? reviewers.find(r => (typeof r === 'string' ? r : r.id) === reviewerKey)?.name ||
                          reviewerKey
                        : reviewerKey;
                      return (
                        <button
                          key={reviewerKey}
                          type="button"
                          className={`paAssigneeChip${isSelected ? ' isSelected' : ''}`}
                          onClick={() => {
                            if (!project) return;
                            const current = project.conf?.defaultAssignees || {};
                            const disciplineAssignees = current[discipline] || [];
                            const updated = isSelected
                              ? disciplineAssignees.filter(a => a !== reviewerKey)
                              : [...disciplineAssignees, reviewerKey];
                            useStore.getState().updateProjectConfig(project.id, {
                              defaultAssignees: {
                                ...current,
                                [discipline]: updated,
                              },
                            });
                          }}
                        >
                          {isSelected && <Check size={11} />}
                          {label}
                        </button>
                      );
                    })}
                  </div>
                </div>
              );
            })}

            {derivedDisciplines.length === 0 && (
              <EmptyState
                title="No disciplines found"
                description="Add drawings first to configure per-discipline default reviewers."
                icon={<Layers size={22} />}
              />
            )}
          </div>
        </WorkspaceDialog>
      )}

      {/* Formal A4 Print Sheet */}
      {printing && <section className="paPrintSheet" aria-hidden="true">
        <header className="paPrintHeader">
          <div className="paPrintBrand">
            <img
              src="/pg-logo.jpg"
              alt="PG Logo"
              style={{ width: 44, height: 44, objectFit: 'contain' }}
            />
            <div>
              <p className="eyebrow" style={{ color: 'var(--nb-accent)' }}>
                PG SHIPMANAGEMENT · PLAN APPROVAL REGISTER
              </p>
              <h1>Plan Approval Status</h1>
            </div>
          </div>
          <div className="paPrintRef">
            <div>
              <strong>{project.name}</strong>
            </div>
            <div>Generated: {safeFormatDate(new Date(), 'yyyy-MM-dd HH:mm')}</div>
          </div>
        </header>

        <div className="paPrintBanner">
          <span>
            Scope:{' '}
            {statusFilters.size > 0 ? Array.from(statusFilters).join(' + ') : 'All Drawings'}
            {disciplineFilter ? ` · ${disciplineFilter}` : ''}
            {filterQuery ? ` · Search: "${filterQuery}"` : ''}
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
              <th>Days</th>
              <th>Assignees</th>
              <th>Status</th>
              <th>Open / Total</th>
            </tr>
          </thead>
          <tbody>
            {filteredDrawings.map(d => {
              const days = getReviewDeadlineDays(d);
              return (
                <tr key={d.id}>
                  <td className="nbMono">{d.customId}</td>
                  <td className="nbMono">{d.drawingNo}</td>
                  <td>{d.version || '0'}</td>
                  <td>{d.currentRound}</td>
                  <td>{d.discipline}</td>
                  <td>{d.title}</td>
                  <td>{reviewDeadlineDateKey(d.reviewDeadline)?.slice(5) ?? '—'}</td>
                  <td>{days !== null ? `${days}d` : '—'}</td>
                  <td>
                    {kjx
                      ? displayedAssignees(d.assignees || [], effectiveReviewers)
                          .map(p => p.name)
                          .join(', ')
                      : (d.assignees || []).join(', ')}
                  </td>
                  <td>{d.status}</td>
                  <td>
                    {d.manualOpenCommentsCount} / {d.manualCommentsCount}
                  </td>
                </tr>
              );
            })}
          </tbody>
        </table>

        <div className="paPrintFooter">
          <div>PG SHIPMANAGEMENT PTE. LTD.</div>
          <div>Plan Approval Platform</div>
        </div>
      </section>}
    </>
  );
};
