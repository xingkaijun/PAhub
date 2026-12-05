import React, { useEffect, useId, useMemo, useRef, useState } from 'react';
import {
  AlertCircle,
  ArrowDown,
  ArrowUp,
  ArrowUpDown,
  ChevronRight,
  Download,
  ExternalLink,
  Image,
  MessageSquare,
  RefreshCw,
  Search,
  X,
} from 'lucide-react';
import { safeFormatDate } from '../lib/date';
import { roundToLetters } from '../lib/rounds';
import {
  commentsQuery,
  exportCommentsXlsx,
  fetchCommentRounds,
  fetchCommentsPage,
  subscribeToCommentChanges,
} from '../services/api/commentsApi';
import {
  commentsPageSizes,
  type CommentRound,
  type CommentsFilters,
  type CommentsOptions,
  type CommentsPageQuery,
  type CommentsPageResponse,
  type CommentsPageRow,
  type CommentsSortKey,
  type CommentsStreamState,
} from '../types/comments';
import { EmptyState } from './nbins/EmptyState';
import { Pagination } from './nbins/Pagination';
import { SkeletonRows } from './nbins/Skeleton';
import { WorkbenchCard, WorkbenchCardGrid } from './nbins/WorkbenchCard';
import { WorkspaceDrawer } from './nbins/WorkspaceDrawer';
import { riseIndex } from './nbins/motion';

const emptyOptions: CommentsOptions = {
  disciplines: [],
  drawingStatuses: [],
  commentStatuses: [],
  rounds: [],
  tags: [],
  initiators: [],
};

const emptyCoverage = {
  totalActiveDrawings: 0,
  parsedPcfDrawings: 0,
  missingPcfDrawings: 0,
  unreadablePcfDrawings: 0,
};

const numberFormat = new Intl.NumberFormat('en');

const defaultPage: CommentsPageQuery = {
  page: 1,
  pageSize: 25,
  sort: 'updatedAt',
  direction: 'desc',
};

const columns: Array<{ key: CommentsSortKey; label: string; className: string }> = [
  { key: 'drawingTitle', label: 'Drawing', className: 'cmColDrawing' },
  { key: 'discipline', label: 'Discipline', className: 'cmColDiscipline' },
  { key: 'drawingStatus', label: 'Dwg Status', className: 'cmColDwgStatus' },
  { key: 'number', label: 'No', className: 'cmColNo' },
  { key: 'round', label: 'First round', className: 'cmColRound' },
  { key: 'status', label: 'Status', className: 'cmColStatus' },
  { key: 'tags', label: 'Tags', className: 'cmColTags' },
  { key: 'ownerName', label: 'Issued by', className: 'cmColOwner' },
  { key: 'ownerComment', label: 'Owner comment', className: 'cmColText' },
  { key: 'builderReply', label: 'Builder reply', className: 'cmColText' },
  { key: 'updatedAt', label: 'Updated', className: 'cmColUpdated' },
];

function pcfLink(projectId: string, drawingId: string, commentId?: string): string {
  return (
    '/pcf/' +
    encodeURIComponent(projectId) +
    '/' +
    encodeURIComponent(drawingId) +
    (commentId ? '#comment=' + encodeURIComponent(commentId) : '')
  );
}

const statusLabel = (value: string) =>
  value ? value.charAt(0).toUpperCase() + value.slice(1) : 'Unknown';

function commentStatusBadgeClass(value: string): string {
  const low = value.toLowerCase();
  if (low === 'closed') return 'statusBadge statusBadge--closed';
  if (low === 'open') return 'statusBadge statusBadge--open';
  return 'statusBadge statusBadge--neutral';
}

function drawingStatusBadgeClass(value: string): string {
  const low = value.toLowerCase();
  if (low === 'approved') return 'statusBadge statusBadge--success';
  if (low === 'reviewing' || low === 'under review') return 'statusBadge statusBadge--warn';
  if (low === 'waiting reply') return 'statusBadge statusBadge--info';
  return 'statusBadge statusBadge--neutral';
}

function RoundMessage({
  label,
  tone,
  text,
  name,
  date,
  hasImages,
}: {
  label: string;
  tone: 'owner' | 'builder';
  text: string;
  name: string;
  date: string;
  hasImages: boolean;
}) {
  const metadata = [name, date && safeFormatDate(date, 'dd MMM yyyy')].filter(Boolean).join(' · ');
  return (
    <div className="cmRoundPane">
      <div className="cmRoundPaneHead">
        <span className="cmRoundPaneRole">
          <span
            className={`cmRoundDot${tone === 'owner' ? ' cmRoundDot--owner' : ''}`}
            aria-hidden="true"
          />
          {label}
        </span>
        {metadata && <span className="cmRoundPaneMeta">{metadata}</span>}
      </div>
      <p className={`cmRoundPaneBody${text ? '' : ' isEmpty'}`}>
        {text || (hasImages ? 'See attached images in PCF.' : '—')}
      </p>
      {!!text && hasImages && (
        <p className="cmRoundImageHint">
          <Image size={11} aria-hidden="true" />
          Images available in PCF
        </p>
      )}
    </div>
  );
}

function RoundHistory({
  projectId,
  drawingId,
  commentId,
  id,
  href,
}: {
  projectId: string;
  drawingId: string;
  commentId: string;
  id: string;
  href: string;
}) {
  const [rounds, setRounds] = useState<CommentRound[] | null>(null);
  const [error, setError] = useState('');

  useEffect(() => {
    setRounds(null);
    setError('');
    const controller = new AbortController();
    void fetchCommentRounds(projectId, drawingId, commentId, controller.signal)
      .then((data) => {
        if (!controller.signal.aborted) setRounds(data);
      })
      .catch((reason) => {
        if (!controller.signal.aborted) {
          setError(reason instanceof Error ? reason.message : 'Unable to load round history.');
        }
      });
    return () => controller.abort();
  }, [projectId, drawingId, commentId]);

  return (
    <section
      id={id}
      aria-label="Round history"
      aria-busy={!rounds && !error}
      className="cmRoundSection"
    >
      <div className="cmRoundSectionHead">
        <div className="cmRoundSectionTitleGroup">
          <h4 className="cmRoundSectionTitle">Round history</h4>
          {rounds && rounds.length > 0 && (
            <span className="nbTag nbTag--accent">
              {rounds.length} {rounds.length === 1 ? 'round' : 'rounds'}
            </span>
          )}
        </div>
        <a
          className="cmRoundPcfLink"
          href={href}
          target="_blank"
          rel="noopener noreferrer"
        >
          Open in PCF
          <ExternalLink size={11} aria-hidden="true" />
        </a>
      </div>

      {error ? (
        <p role="alert" className="cmRoundStatusBox cmRoundStatusBox--error">
          {error}
        </p>
      ) : !rounds ? (
        <p role="status" className="cmRoundStatusBox">
          Loading round history…
        </p>
      ) : !rounds.length ? (
        <p className="cmRoundStatusBox">No rounds recorded.</p>
      ) : (
        <div className="cmRoundList">
          {rounds.map((round, index) => {
            const letter = roundToLetters(round.round);
            const isLatest = rounds.length > 1 && index === rounds.length - 1;
            return (
              <article key={round.round} className="cmRoundCard">
                <header className="cmRoundCardHead">
                  <div className="cmRoundCardHeadLeft">
                    <span className="cmRoundLetter">{letter || round.round}</span>
                    <h5 className="cmRoundHeading">Round {letter || round.round}</h5>
                  </div>
                  {isLatest && <span className="nbTag nbTag--accent">Latest</span>}
                </header>
                <div className="cmRoundSplit">
                  <RoundMessage
                    label="Owner comment"
                    tone="owner"
                    text={round.ownerComment}
                    name={round.ownerName}
                    date={round.ownerDate}
                    hasImages={round.ownerHasImages}
                  />
                  <RoundMessage
                    label="Builder reply"
                    tone="builder"
                    text={round.builderReply}
                    name={round.builderName}
                    date={round.builderReplyDate}
                    hasImages={round.builderHasImages}
                  />
                </div>
              </article>
            );
          })}
        </div>
      )}
    </section>
  );
}

const SelectFilter: React.FC<{
  label: string;
  value: string;
  values: Array<{ value: string; label: string }>;
  onChange: (value: string) => void;
}> = ({ label, value, values, onChange }) => (
  <label className="cmFilterField">
    <span>{label}</span>
    <select
      aria-label={label}
      className="cmFilterControl"
      value={value}
      onChange={(event) => onChange(event.target.value)}
    >
      <option value="">All</option>
      {value && !values.some((option) => option.value === value) && (
        <option value={value}>
          {label === 'Latest round' ? roundToLetters(value) || value : value}
        </option>
      )}
      {values.map((option) => (
        <option key={option.value} value={option.value}>
          {option.label}
        </option>
      ))}
    </select>
  </label>
);

function nonStatusQueryKey(filters: CommentsFilters): string {
  const copy: CommentsFilters = { ...filters };
  delete copy.commentStatus;
  return commentsQuery(copy);
}

export const Comments: React.FC<{ projectId: string | null }> = ({ projectId }) => {
  const [draft, setDraft] = useState<CommentsFilters>({});
  const [request, setRequest] = useState({ filters: {} as CommentsFilters, page: defaultPage });
  const [result, setResult] = useState<{ data: CommentsPageResponse; query: typeof request } | null>(null);
  const [selectedRow, setSelectedRow] = useState<CommentsPageRow | null>(null);
  const historyId = useId();
  const drawerTitleId = useId();
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [exportError, setExportError] = useState<string | null>(null);
  const [exporting, setExporting] = useState(false);
  const [stale, setStale] = useState(false);
  const [streamState, setStreamState] = useState<CommentsStreamState>('connecting');
  const [cacheEpoch, setCacheEpoch] = useState(0);
  const [totalsCache, setTotalsCache] = useState<{
    key: string;
    epoch: number;
    counts: Record<string, number>;
  }>({ key: '', epoch: 0, counts: {} });

  const changeVersion = useRef(0);
  const exportController = useRef<AbortController | null>(null);

  useEffect(() => {
    if (!projectId) return;
    return subscribeToCommentChanges(
      projectId,
      () => {
        changeVersion.current += 1;
        setStale(true);
      },
      setStreamState
    );
  }, [projectId]);

  // Deliberately independent of the project store, SSE state, and drawing changes.
  useEffect(() => {
    if (!projectId) return;
    const controller = new AbortController();
    const startedAtVersion = changeVersion.current;
    setLoading(true);
    setError(null);
    setExportError(null);
    void fetchCommentsPage(projectId, request.filters, request.page, controller.signal)
      .then((data) => {
        if (controller.signal.aborted) return;
        setResult({ data, query: request });
        // An event arriving during a fetch must not be acknowledged by that fetch.
        setStale(changeVersion.current !== startedAtVersion);

        const filterKey = nonStatusQueryKey(request.filters);
        const statusKey = (request.filters.commentStatus || '').toLowerCase();
        setTotalsCache((prev) => {
          const sameBucket = prev.key === filterKey && prev.epoch === cacheEpoch;
          const nextCounts: Record<string, number> = sameBucket ? { ...prev.counts } : {};
          nextCounts[statusKey] = data.pagination.total;
          // When viewing all statuses on a single page, exact per-status counts are already in hand.
          if (!statusKey && data.pagination.total <= data.comments.length) {
            const seen = new Map<string, number>();
            for (const item of data.comments) {
              const low = item.status.toLowerCase();
              seen.set(low, (seen.get(low) ?? 0) + 1);
            }
            for (const s of data.options.commentStatuses) {
              const low = s.toLowerCase();
              nextCounts[low] = seen.get(low) ?? 0;
            }
            if (!Object.hasOwn(nextCounts, 'open')) nextCounts.open = seen.get('open') ?? 0;
            if (!Object.hasOwn(nextCounts, 'closed')) nextCounts.closed = seen.get('closed') ?? 0;
          }
          return { key: filterKey, epoch: cacheEpoch, counts: nextCounts };
        });
      })
      .catch((reason) => {
        if (!controller.signal.aborted) {
          setError(reason instanceof Error ? reason.message : 'Unable to load comments.');
        }
      })
      .finally(() => {
        if (!controller.signal.aborted) setLoading(false);
      });
    return () => controller.abort();
  }, [projectId, request, cacheEpoch]);

  useEffect(
    () => () => {
      exportController.current?.abort();
    },
    [projectId]
  );


  const data = result?.data;
  const options = data?.options ?? emptyOptions;
  const coverage = data?.coverage ?? emptyCoverage;
  const pageRows = data?.comments ?? [];
  const { total, page: currentPage, pageSize } = data?.pagination ?? { total: 0, ...defaultPage };
  const pageCount = Math.max(1, Math.ceil(total / pageSize));
  const shownQuery = result?.query ?? request;
  const filtersChanged = commentsQuery(draft) !== commentsQuery(shownQuery.filters);
  const failedFilters = !!result && commentsQuery(request.filters) !== commentsQuery(result.query.filters);
  const activeStatus = shownQuery.filters.commentStatus || '';
  const activeStatusLow = activeStatus.toLowerCase();

  const statusCards = useMemo(() => {
    const seen = new Set<string>();
    const list: string[] = [];
    const add = (val: string) => {
      const low = val.toLowerCase();
      if (!seen.has(low)) {
        seen.add(low);
        list.push(val);
      }
    };
    const findOpt = (target: string) =>
      options.commentStatuses.find((s) => s.toLowerCase() === target);
    add(findOpt('open') ?? 'open');
    add(findOpt('closed') ?? 'closed');
    for (const s of options.commentStatuses) add(s);
    return list;
  }, [options.commentStatuses]);

  const currentFilterKey = nonStatusQueryKey(shownQuery.filters);
  const resolvedCounts = useMemo(() => {
    if (!result || totalsCache.key !== currentFilterKey || totalsCache.epoch !== cacheEpoch) {
      return {};
    }
    const counts = { ...totalsCache.counts };
    if (counts[''] !== undefined && statusCards.length === 2) {
      const [s0, s1] = [statusCards[0].toLowerCase(), statusCards[1].toLowerCase()];
      if (counts[s0] !== undefined && counts[s1] === undefined) {
        counts[s1] = Math.max(0, counts[''] - counts[s0]);
      } else if (counts[s1] !== undefined && counts[s0] === undefined) {
        counts[s0] = Math.max(0, counts[''] - counts[s1]);
      }
    }
    return counts;
  }, [result, totalsCache, currentFilterKey, cacheEpoch, statusCards]);

  const load = (filters: CommentsFilters, page: CommentsPageQuery) => {
    setSelectedRow(null);
    setLoading(true);
    setRequest({ filters, page });
  };

  const refresh = () => {
    setCacheEpoch((epoch) => epoch + 1);
    if (result?.query === request) {
      load(request.filters, { ...request.page, page: currentPage });
    } else {
      load(request.filters, request.page);
    }
  };

  const updateDraft = (key: keyof CommentsFilters, value: string) =>
    setDraft((current) => ({ ...current, [key]: value }));

  const applyFilters = (event: React.FormEvent) => {
    event.preventDefault();
    load(draft, { ...shownQuery.page, page: 1 });
  };

  const resetFilters = () => {
    setDraft({});
    load({}, { ...shownQuery.page, page: 1 });
  };

  const applyStatusFilter = (nextStatus: string) => {
    const nextFilters: CommentsFilters = { ...shownQuery.filters };
    if (nextStatus) nextFilters.commentStatus = nextStatus;
    else delete nextFilters.commentStatus;

    setDraft((current) => {
      const updated = { ...current };
      if (nextStatus) updated.commentStatus = nextStatus;
      else delete updated.commentStatus;
      return updated;
    });
    load(nextFilters, { ...shownQuery.page, page: 1 });
  };

  const sortBy = (sort: CommentsSortKey) =>
    load(shownQuery.filters, {
      ...shownQuery.page,
      page: 1,
      sort,
      direction:
        shownQuery.page.sort === sort && shownQuery.page.direction === 'asc' ? 'desc' : 'asc',
    });

  const goToPage = (page: number) => {
    if (loading) return;
    const target = Math.max(1, Math.min(pageCount, page));
    if (target !== currentPage) {
      load(shownQuery.filters, { ...shownQuery.page, page: target });
    }
  };

  const download = async () => {
    if (!projectId || !result || exportController.current) return;
    const controller = new AbortController();
    exportController.current = controller;
    setExporting(true);
    setExportError(null);
    try {
      const { blob, filename } = await exportCommentsXlsx(
        projectId,
        result.query.filters,
        controller.signal
      );
      if (controller.signal.aborted) return;
      const url = URL.createObjectURL(blob);
      const link = document.createElement('a');
      link.href = url;
      link.download = filename;
      document.body.appendChild(link);
      link.click();
      link.remove();
      // Give the browser time to consume the blob URL before releasing it.
      setTimeout(() => URL.revokeObjectURL(url), 1000);
    } catch (reason) {
      if (!controller.signal.aborted) {
        setExportError(reason instanceof Error ? reason.message : 'Unable to export comments.');
      }
    } finally {
      exportController.current = null;
      if (!controller.signal.aborted) setExporting(false);
    }
  };

  if (!projectId) {
    return (
      <div className="comments-register-page cmEmptyProject">
        <EmptyState
          icon={<MessageSquare size={22} />}
          title="Comments"
          description="Select a project to view its comments register."
        />
      </div>
    );
  }

  const stringOptions = (values: string[]) => values.map((value) => ({ value, label: value }));
  const totalAllValue = resolvedCounts[''] !== undefined ? resolvedCounts[''] : !activeStatus && result ? total : '—';
  const hasActiveFilters = Boolean(commentsQuery(shownQuery.filters));

  return (
    <div className="comments-register-page">
      <header className="hero cmHero nbRise" style={riseIndex(0)}>
        <div className="heroMain">
          <p className="eyebrow">PCF Comments Register</p>
          <h2>
            Comments <em>Register</em>
          </h2>
          <p className="heroMeta">
            <span>First round per comment · Click a row to inspect round history</span>
            <span>·</span>
            <span>
              Generated {data ? safeFormatDate(data.generatedAt, 'dd MMM yyyy HH:mm:ss') : '—'}
            </span>
          </p>
        </div>

        <div className="cmHeroActions">
          <span
            className={`nbTag ${
              streamState === 'live'
                ? 'nbTag--accent'
                : streamState === 'offline'
                  ? 'cmTag--warn'
                  : 'nbTag--muted'
            }`}
            role="status"
            aria-live="polite"
          >
            <span className={`cmStreamDot cmStreamDot--${streamState}`} aria-hidden="true" />
            {streamState === 'live'
              ? 'Live change notices'
              : streamState === 'offline'
                ? 'Live notices unavailable — refresh manually'
                : 'Connecting live notices…'}
          </span>

          <button type="button" className="nbButton" disabled={loading} onClick={refresh}>
            <RefreshCw size={13} className={loading ? 'cmSpin' : undefined} aria-hidden="true" />
            {loading ? 'Loading' : 'Refresh'}
          </button>

          <button
            type="button"
            className="nbButton nbButton--primary"
            disabled={!result || loading || exporting || filtersChanged || failedFilters}
            onClick={() => void download()}
            title="Export all matching rows, not just this page. Apply filter changes first."
          >
            <Download size={13} aria-hidden="true" />
            {exporting ? 'Exporting…' : 'Export XLSX'}
          </button>
        </div>
      </header>

      {stale && (
        <div role="status" className="cmStaleBanner">
          <span>Project changes detected. The register is unchanged until you refresh.</span>
          <button type="button" disabled={loading} className="nbButton" onClick={refresh}>
            <RefreshCw size={12} aria-hidden="true" />
            Refresh register
          </button>
        </div>
      )}

      {(error || exportError) && (
        <div role="alert" className="alert error cmAlert">
          <AlertCircle size={15} className="cmAlertIcon" aria-hidden="true" />
          <div>
            {error}
            {error && result && <span> Showing the previous successful results.</span>}
            {exportError && <p className="cmAlertSub">{exportError}</p>}
          </div>
        </div>
      )}

      <WorkbenchCardGrid label="Comment status filter cards" className="cmKpiGrid">
        <WorkbenchCard
          index={0}
          tone="accent"
          title={
            <div className="cmKpiHead">
              <span>Total Comments</span>
              <span className="cmKpiDot" aria-hidden="true" />
            </div>
          }
          value={totalAllValue}
          active={!activeStatus}
          onClick={() => applyStatusFilter('')}
          hint="Show all comment statuses"
        >
          <div className="cmKpiFoot">
            <span>{!activeStatus ? 'All statuses' : 'Clear status filter'}</span>
            <span className="cmKpiPill">{!activeStatus ? 'Active' : 'All'}</span>
          </div>
        </WorkbenchCard>

        {statusCards.map((status, index) => {
          const low = status.toLowerCase();
          const isActive = activeStatusLow === low;
          const count = resolvedCounts[low];
          const tone = low === 'closed' ? 'success' : low === 'open' ? 'orange' : 'warn';
          const pct =
            count !== undefined && typeof totalAllValue === 'number' && totalAllValue > 0
              ? `${Math.round((count / totalAllValue) * 100)}%`
              : null;
          return (
            <React.Fragment key={status}>
              <WorkbenchCard
                index={index + 1}
                tone={tone}
                title={
                  <div className="cmKpiHead">
                    <span>{statusLabel(status)}</span>
                    <span className="cmKpiDot" aria-hidden="true" />
                  </div>
                }
                value={count !== undefined ? count : '—'}
                active={isActive}
                onClick={() => applyStatusFilter(isActive ? '' : status)}
                hint={`Filter by ${statusLabel(status)} comments`}
              >
                <div className="cmKpiFoot">
                  <span>{pct ? `${pct} of matching` : 'Click to filter'}</span>
                  <span className="cmKpiPill">{isActive ? 'Active' : 'Filter'}</span>
                </div>
              </WorkbenchCard>
            </React.Fragment>
          );
        })}

        <WorkbenchCard
          index={statusCards.length + 1}
          tone="warn"
          title={
            <div className="cmKpiHead">
              <span>PCF Coverage</span>
              <span className="cmKpiDot" aria-hidden="true" />
            </div>
          }
          value={result ? coverage.parsedPcfDrawings : '—'}
        >
          <div className="cmKpiFoot">
            <span>
              of {numberFormat.format(coverage.totalActiveDrawings)} active drawings
            </span>
            {coverage.missingPcfDrawings + coverage.unreadablePcfDrawings > 0 && (
              <span className="cmKpiPill">
                {coverage.missingPcfDrawings + coverage.unreadablePcfDrawings} gaps
              </span>
            )}
          </div>
        </WorkbenchCard>
      </WorkbenchCardGrid>

      <form onSubmit={applyFilters} className="nbFilterBar cmFilterBar nbRise" style={riseIndex(2)}>
        <div className="cmFilterTop">
          <span className="eyebrow">Filters</span>
          <span className={`cmFilterHint${filtersChanged ? ' isDirty' : ''}`}>
            {filtersChanged
              ? 'Filters changed — apply to update the register.'
              : 'Filters and export use the loaded filters.'}
          </span>
        </div>

        <div className="cmFilterFields">
          <SelectFilter
            label="Discipline"
            value={draft.discipline || ''}
            values={stringOptions(options.disciplines)}
            onChange={(value) => updateDraft('discipline', value)}
          />
          <SelectFilter
            label="Drawing status"
            value={draft.drawingStatus || ''}
            values={stringOptions(options.drawingStatuses)}
            onChange={(value) => updateDraft('drawingStatus', value)}
          />
          <SelectFilter
            label="Latest round"
            value={String(draft.round ?? '')}
            values={options.rounds.map((value) => ({
              value: String(value),
              label: roundToLetters(value),
            }))}
            onChange={(value) => updateDraft('round', value)}
          />
          <SelectFilter
            label="Tag"
            value={draft.tag || ''}
            values={stringOptions(options.tags)}
            onChange={(value) => updateDraft('tag', value)}
          />
          <SelectFilter
            label="Raised by"
            value={draft.initiator || ''}
            values={stringOptions(options.initiators || [])}
            onChange={(value) => updateDraft('initiator', value)}
          />
          <label className="cmFilterField">
            <span>Open older than (days)</span>
            <input
              className="cmFilterControl"
              type="number"
              min={0}
              step={1}
              placeholder="Any age"
              value={draft.openOlderThanDays ?? ''}
              onChange={(event) => updateDraft('openOlderThanDays', event.target.value)}
            />
          </label>
        </div>

        <div className="cmSearchRow">
          <label className="cmFilterField cmSearchField">
            <span>Search all round text</span>
            <span className="cmSearchWrap">
              <Search size={14} className="cmSearchIcon" aria-hidden="true" />
              <input
                type="search"
                className="cmFilterControl cmSearchInput"
                value={draft.q || ''}
                placeholder="Drawing, comment or reply…"
                onChange={(event) => updateDraft('q', event.target.value)}
              />
            </span>
          </label>
          <div className="cmFilterActions">
            <button type="submit" className="nbButton nbButton--primary">
              Apply filters
            </button>
            <button type="button" className="nbButton" onClick={resetFilters}>
              Reset
            </button>
          </div>
        </div>
      </form>

      {!!data?.warnings.length && (
        <details className="cmWarnings">
          <summary>
            {data.warnings.length} drawing{' '}
            {data.warnings.length === 1 ? 'warning' : 'warnings'} — some source data may be
            unavailable
          </summary>
          <ul className="cmWarningsList">
            {data.warnings.map((warning, index) => (
              <li key={warning.drawingId + ':' + index}>
                <a
                  className="cmWarningsLink"
                  href={pcfLink(projectId, warning.drawingId)}
                  target="_blank"
                  rel="noopener noreferrer"
                >
                  {warning.drawingNo || warning.drawingId}
                </a>
                : {warning.message}
              </li>
            ))}
          </ul>
        </details>
      )}

      <section
        aria-label="Comments register"
        aria-busy={loading}
        className="cmRegisterSection nbRise"
        style={riseIndex(3)}
      >
        <div className="tableTools">
          <div className="cmToolsTitleGroup">
            <h3 className="cmSectionHeading">Comments register</h3>
            <span className="nbTag nbTag--muted">
              {numberFormat.format(total)} matching comments
            </span>
          </div>
          <span role="status" className="cmTableStatus">
            {loading ? 'Loading register…' : 'Click a row to inspect round history.'}
          </span>
        </div>

        <div
          className={`tableWrap cmTableWrap${loading && result ? ' isLoading' : ''}`}
          tabIndex={0}
          role="region"
          aria-label="Scrollable comments table"
        >
          <table className="dashboardTable cmTable">
            <caption className="nbSrOnly">
              Project comments, first round per comment. Sort using column headings and click any
              row to inspect round history.
            </caption>
            <thead>
              <tr>
                {columns.map((column) => (
                  <th
                    key={column.key}
                    scope="col"
                    aria-sort={
                      shownQuery.page.sort === column.key
                        ? shownQuery.page.direction === 'asc'
                          ? 'ascending'
                          : 'descending'
                        : 'none'
                    }
                    className={column.className}
                  >
                    <button
                      type="button"
                      disabled={loading}
                      className="cmSortBtn"
                      onClick={() => sortBy(column.key)}
                    >
                      {column.label}
                      {shownQuery.page.sort !== column.key ? (
                        <ArrowUpDown size={11} className="cmSortIconIdle" aria-hidden="true" />
                      ) : shownQuery.page.direction === 'asc' ? (
                        <ArrowUp size={11} className="cmSortIconActive" aria-hidden="true" />
                      ) : (
                        <ArrowDown size={11} className="cmSortIconActive" aria-hidden="true" />
                      )}
                    </button>
                  </th>
                ))}
              </tr>
            </thead>
            <tbody>
              {loading && !result ? (
                <SkeletonRows rows={8} columns={columns.length} />
              ) : pageRows.length > 0 ? (
                pageRows.map((row) => {
                  const href = pcfLink(projectId, row.drawingId, row.commentId);
                  const rowKey = row.drawingId + ':' + row.commentId;
                  const isSelected =
                    selectedRow !== null &&
                    selectedRow.drawingId + ':' + selectedRow.commentId === rowKey;
                  const first = row.firstRound;
                  const roundLabel = first ? roundToLetters(first.round) : '—';
                  const inspectRow = () => setSelectedRow(row);

                  return (
                    <tr
                      key={rowKey}
                      tabIndex={0}
                      aria-label={
                        'Inspect comment ' + row.number + ' for ' + (row.drawingNo || row.drawingId)
                      }
                      onClick={(event) => {
                        if (
                          !(event.target as HTMLElement).closest('a,button') &&
                          !window.getSelection()?.toString()
                        ) {
                          inspectRow();
                        }
                      }}
                      onKeyDown={(event) => {
                        if (
                          event.target === event.currentTarget &&
                          (event.key === 'Enter' || event.key === ' ')
                        ) {
                          event.preventDefault();
                          inspectRow();
                        }
                      }}
                      className={`record-row${isSelected ? ' isSelected' : ''}`}
                    >
                      <td>
                        <a
                          className="cmDrawingLink"
                          href={href}
                          target="_blank"
                          rel="noopener noreferrer"
                          title={row.drawingTitle || row.drawingNo}
                        >
                          <span className="cmClamp2">
                            {row.drawingTitle || row.drawingNo || 'Untitled drawing'}
                          </span>
                          <ExternalLink size={10} className="cmDrawingLinkIcon" aria-hidden="true" />
                        </a>
                        {row.drawingTitle && row.drawingNo && (
                          <p className="cmDrawingNo" title={row.drawingNo}>
                            {row.drawingNo}
                          </p>
                        )}
                      </td>
                      <td className="cmCellMeta">{row.discipline || '—'}</td>
                      <td>
                        <span className={drawingStatusBadgeClass(row.drawingStatus)}>
                          {row.drawingStatus || '—'}
                        </span>
                      </td>
                      <td>
                        <a
                          href={href}
                          target="_blank"
                          rel="noopener noreferrer"
                          className="cmNoLink"
                          aria-label={'Open comment ' + row.number + ' for ' + row.drawingNo}
                        >
                          {row.number}
                        </a>
                        {row.hasImages && (
                          <span className="cmImageFlag" title="Images available in PCF">
                            <Image size={11} aria-label="Has images" />
                          </span>
                        )}
                      </td>
                      <td>
                        <div className="cmRoundCell">
                          <span className="cmRoundBadge">{roundLabel}</span>
                          {row.roundCount > 0 && (
                            <button
                              type="button"
                              className={`cmRoundTrigger${row.roundCount > 1 ? ' hasMulti' : ''}`}
                              disabled={loading}
                              onClick={inspectRow}
                            >
                              <ChevronRight size={11} aria-hidden="true" />
                              {row.roundCount} {row.roundCount === 1 ? 'round' : 'rounds'}
                            </button>
                          )}
                        </div>
                      </td>
                      <td>
                        <span className={commentStatusBadgeClass(row.status)}>
                          {statusLabel(row.status)}
                        </span>
                      </td>
                      <td>
                        <div className="cmTagList">
                          {row.tags.length
                            ? row.tags.map((tag) => (
                                <span
                                  key={tag}
                                  className={`cmTagBadge${tag === 'Cost Affect' ? ' cmTagBadge--cost' : ''}`}
                                >
                                  {tag}
                                </span>
                              ))
                            : '—'}
                        </div>
                      </td>
                      <td className="cmCellMeta">{first?.ownerName || '—'}</td>
                      <td>
                        {first?.ownerDate && (
                          <p className="cmCellDate">
                            {safeFormatDate(first.ownerDate, 'dd MMM yyyy')}
                          </p>
                        )}
                        <p
                          className={`cmClampText${first?.ownerComment ? '' : ' isEmpty'}`}
                          title={first?.ownerComment}
                        >
                          {first?.ownerComment ||
                            (first?.ownerHasImages ? 'See attached images in PCF.' : '—')}
                        </p>
                      </td>
                      <td>
                        {first?.builderReplyDate && (
                          <p className="cmCellDate">
                            {safeFormatDate(first.builderReplyDate, 'dd MMM yyyy')}
                          </p>
                        )}
                        <p
                          className={`cmClampText${first?.builderReply ? '' : ' isEmpty'}`}
                          title={first?.builderReply}
                        >
                          {first?.builderReply ||
                            (first?.builderHasImages ? 'See attached images in PCF.' : '—')}
                        </p>
                      </td>
                      <td className="cmUpdatedCell" title={row.updatedAt}>
                        <span>{safeFormatDate(row.updatedAt, 'dd MMM yyyy')}</span>
                        <p className="cmUpdatedTime">{safeFormatDate(row.updatedAt, 'HH:mm')}</p>
                      </td>
                    </tr>
                  );
                })
              ) : (
                <tr>
                  <td colSpan={columns.length} className="cmEmptyCell">
                    {error && !result ? (
                      <EmptyState
                        icon={<AlertCircle size={22} />}
                        title="Comments are unavailable"
                        description="Use Refresh to try loading the register again."
                        actionLabel="Refresh"
                        onAction={refresh}
                      />
                    ) : result ? (
                      <EmptyState
                        title="No comments match the loaded filters"
                        description={
                          hasActiveFilters
                            ? 'Adjust your filters or clear them to see all comments.'
                            : 'No comments have been recorded in this project yet.'
                        }
                        actionLabel={hasActiveFilters ? 'Reset filters' : undefined}
                        onAction={hasActiveFilters ? resetFilters : undefined}
                      />
                    ) : (
                      <EmptyState
                        title="Load the comments register"
                        description="Use Refresh to fetch comments for this project."
                        actionLabel="Refresh"
                        onAction={refresh}
                      />
                    )}
                  </td>
                </tr>
              )}
            </tbody>
          </table>
        </div>

        <Pagination
          page={currentPage}
          pageCount={pageCount}
          from={total ? (currentPage - 1) * pageSize + 1 : 0}
          to={Math.min(currentPage * pageSize, total)}
          total={total}
          pageSize={pageSize}
          pageSizeOptions={commentsPageSizes}
          onPageChange={goToPage}
          onPageSizeChange={(size) => {
            if (loading) return;
            const valid = commentsPageSizes.find((value) => value === size);
            if (valid) load(shownQuery.filters, { ...shownQuery.page, page: 1, pageSize: valid });
          }}
          label="Comments pagination"
        />
      </section>

      {selectedRow && (
            <WorkspaceDrawer className="cmDrawer" labelledBy={drawerTitleId} onClose={() => setSelectedRow(null)}>
              <header className="nbDrawerHeader">
                <div className="nbDrawerTitleGroup">
                  <div className="nbDetailHeader__eyebrow">
                    <span>{selectedRow.drawingNo || selectedRow.drawingId}</span>
                    {selectedRow.discipline && <span>· {selectedRow.discipline}</span>}
                    <span>· Comment #{selectedRow.number}</span>
                    <span className={commentStatusBadgeClass(selectedRow.status)}>
                      {statusLabel(selectedRow.status)}
                    </span>
                  </div>
                  <h3 id={drawerTitleId} className="nbDetailHeader__title">
                    {selectedRow.drawingTitle || selectedRow.drawingNo || 'Comment Details'}
                  </h3>
                </div>

                <div className="nbDrawerHeaderActions">
                  <a
                    className="nbButton nbButton--primary"
                    href={pcfLink(projectId, selectedRow.drawingId, selectedRow.commentId)}
                    target="_blank"
                    rel="noopener noreferrer"
                  >
                    Open in PCF
                    <ExternalLink size={12} aria-hidden="true" />
                  </a>
                  <button
                    data-drawer-close
                    type="button"
                    className="nbIconButton"
                    aria-label="Close drawer"
                    onClick={() => setSelectedRow(null)}
                  >
                    <X size={15} aria-hidden="true" />
                  </button>
                </div>
              </header>

              <div className="nbDrawerBody">
                <div className="nbDetailStack">
                  <div className="cmDrawerMetaCard">
                    <div className="cmDrawerMetaGrid">
                      <div className="cmDrawerMetaCell">
                        <span className="nbLabel">Dwg Status</span>
                        <span className={drawingStatusBadgeClass(selectedRow.drawingStatus)}>
                          {selectedRow.drawingStatus || '—'}
                        </span>
                      </div>
                      <div className="cmDrawerMetaCell">
                        <span className="nbLabel">Rounds</span>
                        <strong className="cmDrawerMetaValue">{selectedRow.roundCount}</strong>
                      </div>
                      <div className="cmDrawerMetaCell">
                        <span className="nbLabel">Updated</span>
                        <strong className="cmDrawerMetaValue">
                          {safeFormatDate(selectedRow.updatedAt, 'dd MMM yyyy HH:mm')}
                        </strong>
                      </div>
                      <div className="cmDrawerMetaCell">
                        <span className="nbLabel">Tags</span>
                        <div className="cmDrawerTags">
                          {selectedRow.tags.length ? (
                            selectedRow.tags.map((tag) => (
                              <span
                                key={tag}
                                className={`cmTagBadge${tag === 'Cost Affect' ? ' cmTagBadge--cost' : ''}`}
                              >
                                {tag}
                              </span>
                            ))
                          ) : (
                            <span className="cmMuted">—</span>
                          )}
                        </div>
                      </div>
                    </div>
                  </div>

                  <RoundHistory
                    projectId={projectId}
                    drawingId={selectedRow.drawingId}
                    commentId={selectedRow.commentId}
                    id={historyId}
                    href={pcfLink(projectId, selectedRow.drawingId, selectedRow.commentId)}
                  />
                </div>
              </div>
            </WorkspaceDrawer>
      )}
    </div>
  );
};
