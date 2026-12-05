import React, { useEffect, useId, useRef, useState } from 'react';
import { inventoryStyles, inventoryBadgeClass } from './inventoryStyles';
import { AlertCircle, ArrowDown, ArrowUp, ArrowUpDown, ChevronDown, ChevronLeft, ChevronRight, Download, ExternalLink, Image, MessageSquare, RefreshCw, Search } from 'lucide-react';
import { safeFormatDate } from '../lib/date';
import { roundToLetters } from '../lib/rounds';
import { commentsQuery, exportCommentsXlsx, fetchCommentsPage, fetchCommentRounds, subscribeToCommentChanges } from '../services/api/commentsApi';
import { commentsPageSizes, type CommentRound, type CommentsFilters, type CommentsOptions, type CommentsPageQuery, type CommentsPageResponse, type CommentsSortKey, type CommentsStreamState } from '../types/comments';

const actionClass = inventoryStyles.action;
const inputClass = inventoryStyles.input;
const emptyOptions: CommentsOptions = { disciplines: [], drawingStatuses: [], commentStatuses: [], rounds: [], tags: [] };
const numberFormat = new Intl.NumberFormat('en');
const defaultPage: CommentsPageQuery = { page: 1, pageSize: 25, sort: 'updatedAt', direction: 'desc' };
const columns: Array<{ key: CommentsSortKey; label: string; width: string }> = [
  { key: 'drawingTitle', label: 'Drawing', width: 'min-w-[200px]' },
  { key: 'discipline', label: 'Discipline', width: 'min-w-[100px]' },
  { key: 'drawingStatus', label: 'Dwg Status', width: 'min-w-[112px]' },
  { key: 'number', label: 'No', width: 'min-w-[58px]' },
  { key: 'round', label: 'First round', width: 'min-w-[100px]' },
  { key: 'status', label: 'Status', width: 'min-w-[90px]' },
  { key: 'tags', label: 'Tags', width: 'min-w-[116px]' },
  { key: 'ownerName', label: 'Issued by', width: 'min-w-[110px]' },
  { key: 'ownerComment', label: 'Owner comment', width: 'min-w-[280px]' },
  { key: 'builderReply', label: 'Builder reply', width: 'min-w-[280px]' },
  { key: 'updatedAt', label: 'Updated', width: 'min-w-[126px]' },
];

function pcfLink(projectId: string, drawingId: string, commentId?: string): string {
  return '/pcf/' + encodeURIComponent(projectId) + '/' + encodeURIComponent(drawingId)
    + (commentId ? '#comment=' + encodeURIComponent(commentId) : '');
}

function RoundHistory({ projectId, drawingId, commentId, id, href }: { projectId: string; drawingId: string; commentId: string; id: string; href: string }) {
  const [rounds, setRounds] = useState<CommentRound[] | null>(null);
  const [error, setError] = useState('');
  useEffect(() => {
    const controller = new AbortController();
    void fetchCommentRounds(projectId, drawingId, commentId, controller.signal).then(data => {
      if (!controller.signal.aborted) setRounds(data);
    }).catch(reason => {
      if (!controller.signal.aborted) setError(reason instanceof Error ? reason.message : 'Unable to load round history.');
    });
    return () => controller.abort();
  }, [projectId, drawingId, commentId]);

  return <section id={id} aria-label="Round history" aria-busy={!rounds && !error} className="space-y-3">
    <div className="flex flex-wrap items-center justify-between gap-2">
      <div className="flex items-center gap-2">
        <h4 className="text-[11px] font-bold uppercase tracking-wider text-slate-700">Round history</h4>
        {rounds && rounds.length > 0 && <span className={inventoryStyles.badge + ' border-teal-200 bg-teal-50 text-teal-700'}>{rounds.length} {rounds.length === 1 ? 'round' : 'rounds'}</span>}
      </div>
      <a className="inline-flex items-center gap-1.5 rounded-full border border-slate-200 bg-white px-3 py-1 text-[10px] font-bold text-teal-700 shadow-xs transition-colors hover:border-teal-200 hover:bg-teal-50 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-teal-500" href={href} target="_blank" rel="noopener noreferrer">Open in PCF <ExternalLink size={11} aria-hidden="true" /></a>
    </div>
    {error ? <p role="alert" className="rounded-xl border border-rose-200 bg-rose-50 px-4 py-3 text-[11px] text-rose-800">{error}</p>
      : !rounds ? <p role="status" className="rounded-xl border border-slate-200 bg-white px-4 py-3.5 text-[11px] text-slate-500">Loading round history…</p>
      : !rounds.length ? <p className="rounded-xl border border-slate-200 bg-white px-4 py-3.5 text-[11px] text-slate-500">No rounds recorded.</p>
      : <div className="space-y-2.5">{rounds.map((round, index) => {
        const letter = roundToLetters(round.round);
        const isLatest = rounds.length > 1 && index === rounds.length - 1;
        return <article key={round.round} className="overflow-hidden rounded-xl border border-slate-200 bg-white shadow-xs">
          <header className="flex flex-wrap items-center justify-between gap-2 border-b border-slate-100 bg-slate-50 px-4 py-2">
            <div className="flex items-center gap-2">
              <span className="inline-flex h-5 min-w-5 items-center justify-center rounded-md border border-teal-200 bg-teal-50 px-1.5 text-[10px] font-black text-teal-700">{letter || round.round}</span>
              <h5 className="text-[11px] font-bold text-slate-800">Round {letter}</h5>
            </div>
            {isLatest && <span className={inventoryStyles.badge + ' border-teal-200 bg-teal-50 text-teal-700'}>Latest</span>}
          </header>
          <div className="grid divide-y divide-slate-100 sm:grid-cols-2 sm:divide-x sm:divide-y-0">
            <RoundMessage label="Owner comment" tone="owner" text={round.ownerComment} name={round.ownerName} date={round.ownerDate} hasImages={round.ownerHasImages} />
            <RoundMessage label="Builder reply" tone="builder" text={round.builderReply} name={round.builderName} date={round.builderReplyDate} hasImages={round.builderHasImages} />
          </div>
        </article>;
      })}</div>}
  </section>;
}

function RoundMessage({ label, tone, text, name, date, hasImages }: { label: string; tone: 'owner' | 'builder'; text: string; name: string; date: string; hasImages: boolean }) {
  const metadata = [name, date && safeFormatDate(date, 'dd MMM yyyy')].filter(Boolean).join(' · ');
  return <div className="min-w-0 px-4 py-3">
    <div className="flex flex-wrap items-baseline justify-between gap-2">
      <span className="inline-flex items-center gap-1.5 text-[10px] font-bold uppercase tracking-wider text-slate-500">
        <span className={`h-1.5 w-1.5 rounded-full ${tone === 'owner' ? 'bg-[var(--inventory-accent,#006a63)]' : 'bg-slate-400'}`} aria-hidden="true" />
        {label}
      </span>
      {metadata && <span className="text-[10px] text-slate-400">{metadata}</span>}
    </div>
    <p className={`mt-2 whitespace-pre-wrap break-words text-[11px] leading-relaxed ${text ? 'text-slate-700' : 'text-slate-400'}`}>{text || (hasImages ? 'See attached images in PCF.' : '—')}</p>
    {!!text && hasImages && <p className="mt-2 inline-flex items-center gap-1 rounded-md border border-slate-200 bg-slate-50 px-2 py-0.5 text-[10px] font-medium text-slate-500"><Image size={11} aria-hidden="true" />Images available in PCF</p>}
  </div>;
}

const statusLabel = (value: string) => value ? value.charAt(0).toUpperCase() + value.slice(1) : 'Unknown';

const SelectFilter: React.FC<{
  label: string; value: string; values: Array<{ value: string; label: string }>; onChange: (value: string) => void;
}> = ({ label, value, values, onChange }) => (
  <label className="flex flex-col gap-1.5">
    <span className="text-[10px] font-bold text-slate-500">{label}</span>
    <select aria-label={label} className={inputClass} value={value} onChange={event => onChange(event.target.value)}>
      <option value="">All</option>
      {value && !values.some(option => option.value === value) && <option value={value}>{label === 'Latest round' ? roundToLetters(value) || value : value}</option>}
      {values.map(option => <option key={option.value} value={option.value}>{option.label}</option>)}
    </select>
  </label>
);

export const Comments: React.FC<{ projectId: string | null }> = ({ projectId }) => {
  const [draft, setDraft] = useState<CommentsFilters>({});
  const [request, setRequest] = useState({ filters: {} as CommentsFilters, page: defaultPage });
  const [result, setResult] = useState<{ data: CommentsPageResponse; query: typeof request } | null>(null);
  const [expanded, setExpanded] = useState<string | null>(null);
  const historyId = useId();
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [exportError, setExportError] = useState<string | null>(null);
  const [exporting, setExporting] = useState(false);
  const [stale, setStale] = useState(false);
  const [streamState, setStreamState] = useState<CommentsStreamState>('connecting');
  const changeVersion = useRef(0);
  const exportController = useRef<AbortController | null>(null);

  useEffect(() => {
    if (!projectId) return;
    return subscribeToCommentChanges(projectId, () => {
      changeVersion.current += 1;
      setStale(true);
    }, setStreamState);
  }, [projectId]);

  // Deliberately independent of the project store, SSE state, and drawing changes.
  useEffect(() => {
    if (!projectId) return;
    const controller = new AbortController();
    const startedAtVersion = changeVersion.current;
    setLoading(true);
    setError(null);
    setExportError(null);
    void fetchCommentsPage(projectId, request.filters, request.page, controller.signal).then(data => {
      if (controller.signal.aborted) return;
      setResult({ data, query: request });
      // An event arriving during a fetch must not be acknowledged by that fetch.
      setStale(changeVersion.current !== startedAtVersion);
    }).catch(reason => {
      if (!controller.signal.aborted) setError(reason instanceof Error ? reason.message : 'Unable to load comments.');
    }).finally(() => {
      if (!controller.signal.aborted) setLoading(false);
    });
    return () => controller.abort();
  }, [projectId, request]);

  useEffect(() => () => { exportController.current?.abort(); }, [projectId]);

  const data = result?.data;
  const options = data?.options ?? emptyOptions;
  const pageRows = data?.comments ?? [];
  const { total, page: currentPage, pageSize } = data?.pagination ?? { total: 0, ...defaultPage };
  const pageCount = Math.max(1, Math.ceil(total / pageSize));
  const shownQuery = result?.query ?? request;
  const filtersChanged = commentsQuery(draft) !== commentsQuery(shownQuery.filters);
  const failedFilters = !!result && commentsQuery(request.filters) !== commentsQuery(result.query.filters);

  const load = (filters: CommentsFilters, page: CommentsPageQuery) => {
    setExpanded(null);
    setLoading(true);
    setRequest({ filters, page });
  };
  const refresh = () => result?.query === request
    ? load(request.filters, { ...request.page, page: currentPage })
    : load(request.filters, request.page);
  const updateDraft = (key: keyof CommentsFilters, value: string) => setDraft(current => ({ ...current, [key]: value }));
  const applyFilters = (event: React.FormEvent) => { event.preventDefault(); load(draft, { ...shownQuery.page, page: 1 }); };
  const resetFilters = () => { setDraft({}); load({}, { ...shownQuery.page, page: 1 }); };
  const sortBy = (sort: CommentsSortKey) => load(shownQuery.filters, { ...shownQuery.page, page: 1, sort, direction: shownQuery.page.sort === sort && shownQuery.page.direction === 'asc' ? 'desc' : 'asc' });
  const goToPage = (page: number) => load(shownQuery.filters, { ...shownQuery.page, page });
  const download = async () => {
    if (!projectId || !result || exportController.current) return;
    const controller = new AbortController();
    exportController.current = controller;
    setExporting(true);
    setExportError(null);
    try {
      const { blob, filename } = await exportCommentsXlsx(projectId, result.query.filters, controller.signal);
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
      if (!controller.signal.aborted) setExportError(reason instanceof Error ? reason.message : 'Unable to export comments.');
    } finally {
      exportController.current = null;
      if (!controller.signal.aborted) setExporting(false);
    }
  };

  if (!projectId) return (
    <div className="flex flex-1 flex-col items-center justify-center gap-3 p-12 text-center">
      <MessageSquare size={28} className="text-teal-600" />
      <h2 className="text-lg font-bold text-slate-800">Comments</h2>
      <p className="text-sm text-slate-500">Select a project to view its comments register.</p>
    </div>
  );

  const stringOptions = (values: string[]) => values.map(value => ({ value, label: value }));
  return (
    <div className="comments-register-page flex min-w-0 flex-1 flex-col text-slate-700">
      <header className="flex flex-wrap items-center justify-between gap-4 border-b border-slate-100 px-5 py-5 sm:px-7">
        <div>
          <h2 className="flex items-center gap-2 text-lg font-black tracking-tight text-slate-900"><MessageSquare size={20} className="text-teal-600" />Comments</h2>
          <p className="mt-1 text-xs text-slate-500">First round per comment · Expand a row to read the full history.</p>
          <p className="mt-2 text-[10px] text-slate-400">
            Generated {data ? safeFormatDate(data.generatedAt, 'dd MMM yyyy HH:mm:ss') : '—'}
            <span className="mx-2">·</span>
            {streamState === 'live' ? 'Live change notices' : streamState === 'offline' ? 'Live notices unavailable — refresh manually' : 'Connecting live notices…'}
          </p>
        </div>
        <div className="flex items-center gap-2">
          <button type="button" className={actionClass + ' ' + inventoryStyles.secondary} disabled={loading} onClick={refresh}>
            <RefreshCw size={13} className={loading ? 'animate-spin motion-reduce:animate-none' : ''} />{loading ? 'Loading' : 'Refresh'}
          </button>
          <button type="button" className={actionClass + ' ' + inventoryStyles.primary} disabled={!result || loading || exporting || filtersChanged || failedFilters} onClick={() => void download()} title="Export all matching rows, not just this page. Apply filter changes first.">
            <Download size={13} />{exporting ? 'Exporting…' : 'Export Excel'}
          </button>
        </div>
      </header>

      {stale && <div role="status" className="flex flex-wrap items-center justify-between gap-3 border-b border-teal-100 bg-teal-50 px-5 py-3 text-xs text-teal-800 sm:px-7">
        <span>Project changes detected. The register is unchanged until you refresh.</span>
        <button type="button" disabled={loading} className={actionClass + ' border-teal-200 bg-white text-teal-700 hover:bg-teal-100'} onClick={refresh}><RefreshCw size={12} />Refresh register</button>
      </div>}
      {(error || exportError) && <div role="alert" className="flex items-start gap-2 border-b border-rose-100 bg-rose-50 px-5 py-3 text-xs text-rose-800 sm:px-7">
        <AlertCircle size={15} className="mt-0.5 shrink-0" />
        <div>{error}{error && result && <span> Showing the previous successful results.</span>}{exportError && <p>{exportError}</p>}</div>
      </div>}

      <form onSubmit={applyFilters} className={inventoryStyles.filterBar}>
        <div className="mb-3 flex flex-wrap items-baseline justify-between gap-2">
          <h3 className="text-xs font-bold text-slate-700">Filters</h3>
          <span className="text-[10px] text-slate-500">{filtersChanged ? 'Filters changed — apply to update the register.' : 'Filters and export use the loaded filters.'}</span>
        </div>
        <div className="grid grid-cols-2 gap-3 md:grid-cols-3 xl:grid-cols-6">
          <SelectFilter label="Discipline" value={draft.discipline || ''} values={stringOptions(options.disciplines)} onChange={value => updateDraft('discipline', value)} />
          <SelectFilter label="Drawing status" value={draft.drawingStatus || ''} values={stringOptions(options.drawingStatuses)} onChange={value => updateDraft('drawingStatus', value)} />
          <SelectFilter label="Comment status" value={draft.commentStatus || ''} values={options.commentStatuses.map(value => ({ value, label: statusLabel(value) }))} onChange={value => updateDraft('commentStatus', value)} />
          <SelectFilter label="Latest round" value={String(draft.round ?? '')} values={options.rounds.map(value => ({ value: String(value), label: roundToLetters(value) }))} onChange={value => updateDraft('round', value)} />
          <SelectFilter label="Tag" value={draft.tag || ''} values={stringOptions(options.tags)} onChange={value => updateDraft('tag', value)} />
          <label className="flex flex-col gap-1.5"><span className="text-[10px] font-bold text-slate-500">Open older than (days)</span><input className={inputClass} type="number" min={0} step={1} placeholder="Any age" value={draft.openOlderThanDays ?? ''} onChange={event => updateDraft('openOlderThanDays', event.target.value)} /></label>
        </div>
        <div className="mt-3 flex flex-wrap items-end gap-3">
          <label className="flex min-w-[180px] flex-1 flex-col gap-1.5"><span className="text-[10px] font-bold text-slate-500">Search all round text</span><span className="relative"><Search size={14} className="pointer-events-none absolute left-3 top-2.5 text-slate-400" /><input type="search" className={inputClass + ' pl-9'} value={draft.q || ''} placeholder="Drawing, comment or reply…" onChange={event => updateDraft('q', event.target.value)} /></span></label>
          <button type="submit" className={actionClass + ' border-teal-700 bg-teal-700 text-white hover:bg-teal-800'}>Apply filters</button>
          <button type="button" className={actionClass + ' border-slate-200 bg-white text-slate-500 hover:text-teal-700'} onClick={resetFilters}>Reset</button>
        </div>
      </form>

      {!!data?.warnings.length && <details className="border-b border-slate-100 bg-slate-50 px-5 py-3 text-xs sm:px-7">
        <summary className="cursor-pointer font-semibold text-slate-600">{data.warnings.length} drawing {data.warnings.length === 1 ? 'warning' : 'warnings'} — some source data may be unavailable</summary>
        <ul className="mt-2 space-y-1 text-slate-500">{data.warnings.map((warning, index) => <li key={warning.drawingId + ':' + index}><a className="font-semibold text-teal-700 underline underline-offset-2" href={pcfLink(projectId, warning.drawingId)} target="_blank" rel="noopener noreferrer">{warning.drawingNo || warning.drawingId}</a>: {warning.message}</li>)}</ul>
      </details>}

      <section aria-label="Comments register" aria-busy={loading} className="flex min-h-[240px] min-w-0 flex-1 flex-col">
        <div className="flex flex-wrap items-center justify-between gap-2 px-5 py-3 sm:px-7">
          <h3 className="text-xs font-bold text-slate-700">Comments register <span className="ml-2 font-normal text-slate-400">{numberFormat.format(total)} matching comments</span></h3>
          <span role="status" className="text-[10px] text-slate-400">{loading ? 'Loading register…' : 'Click a row to open its comment in a new PCF tab.'}</span>
        </div>
        <div className={'max-h-[max(28rem,calc(100dvh-10rem))] flex-none overflow-auto transition-opacity motion-reduce:transition-none ' + (loading && result ? 'opacity-50' : '')} style={{ containerType: 'inline-size' }} tabIndex={0} role="region" aria-label="Scrollable comments table">
          <table className="w-full border-collapse text-left text-xs">
            <caption className="sr-only">Project comments, first round per comment. Sort using column headings and expand rows for round history.</caption>
            <thead className="sticky top-0 z-10 bg-slate-50 text-[10px] font-bold text-slate-500">
              <tr>{columns.map(column => <th key={column.key} scope="col" aria-sort={shownQuery.page.sort === column.key ? (shownQuery.page.direction === 'asc' ? 'ascending' : 'descending') : 'none'} className={'border-y border-slate-200 px-3 py-3 first:pl-5 ' + column.width}>
                <button type="button" disabled={loading} className="flex w-full items-center gap-1.5 whitespace-nowrap text-left transition-colors hover:text-teal-700 focus-visible:outline-teal-500" onClick={() => sortBy(column.key)}>
                  {column.label}{shownQuery.page.sort !== column.key ? <ArrowUpDown size={11} className="text-slate-300" /> : shownQuery.page.direction === 'asc' ? <ArrowUp size={11} className="text-teal-600" /> : <ArrowDown size={11} className="text-teal-600" />}
                </button>
              </th>)}</tr>
            </thead>
            <tbody className={inventoryStyles.divider}>
              {pageRows.map(row => {
                const href = pcfLink(projectId, row.drawingId, row.commentId);
                const rowKey = row.drawingId + ':' + row.commentId;
                const isExpanded = expanded === rowKey;
                const first = row.firstRound;
                const roundLabel = first ? roundToLetters(first.round) : '—';
                const openRow = () => window.open(href, '_blank', 'noopener,noreferrer');
                return <React.Fragment key={rowKey}><tr tabIndex={0} aria-label={'Open comment ' + row.number + ' for ' + row.drawingNo}
                  onClick={event => { if (!(event.target as HTMLElement).closest('a,button') && !window.getSelection()?.toString()) openRow(); }}
                  onKeyDown={event => { if (event.target === event.currentTarget && event.key === 'Enter') openRow(); }}
                  className={inventoryStyles.row + ' ' + (isExpanded ? 'bg-teal-50' : inventoryStyles.rowHover) + ' cursor-pointer align-top focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-teal-500'}>
                  <td className={'max-w-[260px] px-3 py-3 pl-5' + (isExpanded ? ' shadow-[inset_3px_0_0_0_var(--inventory-accent,#006a63)]' : '')}><a className="inline-flex items-start gap-1 font-semibold leading-snug text-teal-700 hover:underline focus-visible:outline-teal-500" href={href} target="_blank" rel="noopener noreferrer" title={row.drawingTitle || row.drawingNo}><span className="line-clamp-2">{row.drawingTitle || row.drawingNo || 'Untitled drawing'}</span><ExternalLink size={10} className="mt-0.5 shrink-0" /></a>{row.drawingTitle && row.drawingNo && <p className="mt-1 truncate text-[10px] leading-relaxed text-slate-500" title={row.drawingNo}>{row.drawingNo}</p>}</td>
                  <td className="px-3 py-3 text-[11px]">{row.discipline || '—'}</td>
                  <td className="px-3 py-3"><span className={inventoryBadgeClass(row.drawingStatus)}>{row.drawingStatus || '—'}</span></td>
                  <td className="px-3 py-3 tabular-nums"><a href={href} target="_blank" rel="noopener noreferrer" className="font-semibold text-teal-700 hover:underline" aria-label={'Open comment ' + row.number + ' for ' + row.drawingNo}>{row.number}</a>{row.hasImages && <span className="mt-2 flex text-slate-400" title="Images available in PCF"><Image size={12} aria-label="Has images" /></span>}</td>
                  <td className="px-3 py-3"><div className="flex flex-col items-start gap-1.5"><span className={inventoryBadgeClass(roundLabel, 'round')}>{roundLabel}</span>{row.roundCount > 0 && <button type="button" className={'inline-flex items-center gap-1 whitespace-nowrap rounded-md border px-1.5 py-0.5 text-[10px] font-semibold focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-teal-500 focus-visible:ring-offset-1 ' + (isExpanded ? 'border-transparent bg-[var(--inventory-accent,#006a63)] text-white shadow-xs' : row.roundCount > 1 ? 'border-teal-200 bg-teal-50 text-teal-700 hover:bg-teal-100/70' : 'border-slate-200 bg-white text-slate-500 hover:border-teal-200 hover:text-teal-700')} aria-expanded={isExpanded} aria-controls={isExpanded ? historyId : undefined} disabled={loading} onClick={() => setExpanded(isExpanded ? null : rowKey)}>{isExpanded ? <ChevronDown size={11} /> : <ChevronRight size={11} />}{isExpanded ? 'Hide rounds' : `${row.roundCount} ${row.roundCount === 1 ? 'round' : 'rounds'}`}</button>}</div></td>
                  <td className="px-3 py-3"><span className={inventoryBadgeClass(row.status)}>{statusLabel(row.status)}</span></td>
                  <td className="px-3 py-3"><div className="flex max-w-[180px] flex-wrap gap-1">{row.tags.length ? row.tags.map(tag => <span key={tag} className={inventoryBadgeClass(tag, 'tag')}>{tag}</span>) : '—'}</div></td>
                  <td className="px-3 py-3 text-[11px] text-slate-600">{first?.ownerName || '—'}</td>
                  <td className="max-w-[360px] px-3 py-3">{first?.ownerDate && <p className="mb-1 text-[10px] text-slate-400">{safeFormatDate(first.ownerDate, 'dd MMM yyyy')}</p>}<p className="line-clamp-12 whitespace-pre-wrap break-words text-[11px] leading-relaxed" title={first?.ownerComment}>{first?.ownerComment || (first?.ownerHasImages ? 'See attached images in PCF.' : '—')}</p></td>
                  <td className="max-w-[360px] px-3 py-3">{first?.builderReplyDate && <p className="mb-1 text-[10px] text-slate-400">{safeFormatDate(first.builderReplyDate, 'dd MMM yyyy')}</p>}<p className="line-clamp-12 whitespace-pre-wrap break-words text-[11px] leading-relaxed" title={first?.builderReply}>{first?.builderReply || (first?.builderHasImages ? 'See attached images in PCF.' : '—')}</p></td>
                  <td className="whitespace-nowrap px-3 py-3 text-[10px] text-slate-500" title={row.updatedAt}>{safeFormatDate(row.updatedAt, 'dd MMM yyyy')}<p className="mt-1 text-slate-400">{safeFormatDate(row.updatedAt, 'HH:mm')}</p></td>
                </tr>{isExpanded && <tr className="bg-slate-50"><td colSpan={columns.length} className="bg-slate-50 p-0 align-top"><div className="sticky left-0 bg-slate-50 px-5 py-4 shadow-[inset_3px_0_0_0_var(--inventory-accent,#006a63)] sm:px-7" style={{ width: '100cqw', maxWidth: '100%' }}><RoundHistory projectId={projectId} drawingId={row.drawingId} commentId={row.commentId} id={historyId} href={href} /></div></td></tr>}</React.Fragment>;
              })}
              {!pageRows.length && <tr><td colSpan={columns.length} className="px-5 py-14 text-center text-sm text-slate-400">{loading ? 'Loading comments…' : error && !result ? 'Comments are unavailable. Use Refresh to try again.' : result ? 'No comments match the loaded filters.' : 'Load the comments register to get started.'}</td></tr>}
            </tbody>
          </table>
        </div>
        <footer className="flex shrink-0 flex-wrap items-center justify-between gap-3 border-t border-slate-100 px-5 py-4 text-[10px] text-slate-500 sm:px-7">
          <span>{total ? numberFormat.format((currentPage - 1) * pageSize + 1) + '–' + numberFormat.format(Math.min(currentPage * pageSize, total)) : '0'} of {numberFormat.format(total)} comments</span>
          <div className="flex items-center gap-3">
            <label className="flex items-center gap-2">Rows per page<select className="rounded border border-slate-200 bg-white px-2 py-1.5 outline-teal-500" value={pageSize} disabled={loading} onChange={event => {
              const size = commentsPageSizes.find(value => value === Number(event.target.value));
              if (size) load(shownQuery.filters, { ...shownQuery.page, page: 1, pageSize: size });
            }}>{commentsPageSizes.map(size => <option key={size} value={size}>{size}</option>)}</select></label>
            <button type="button" aria-label="Previous page" disabled={loading || currentPage <= 1} className="rounded border border-slate-200 p-1.5 transition-colors hover:bg-teal-50 disabled:opacity-30" onClick={() => goToPage(currentPage - 1)}><ChevronLeft size={14} /></button>
            <span className="tabular-nums">{currentPage} / {pageCount}</span>
            <button type="button" aria-label="Next page" disabled={loading || currentPage >= pageCount} className="rounded border border-slate-200 p-1.5 transition-colors hover:bg-teal-50 disabled:opacity-30" onClick={() => goToPage(currentPage + 1)}><ChevronRight size={14} /></button>
          </div>
        </footer>
      </section>
    </div>
  );
};
