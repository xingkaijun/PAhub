import React, { useEffect, useMemo, useRef, useState } from 'react';
import { AlertTriangle, ExternalLink, Loader2, Search, X } from 'lucide-react';
import { WorkspaceDialog } from './nbins/WorkspaceDialog';
import { searchComments } from '../services/api/searchApi';
import { roundToLetters } from '../lib/rounds';
import { safeFormatDate } from '../lib/date';
import { SEARCH_MIN_LENGTH, type CommentSearchHit, type CommentSearchResponse } from '../types/search';

const INCLUDE_OTHERS_KEY = 'pahub.globalSearch.includeOtherProjects';
const DEBOUNCE_MS = 300;
// Searching every project is heavier: wait for a longer pause, or run at once on Enter.
const ALL_DEBOUNCE_MS = 800;

/** True when a key event comes from a text field or rich editor, where Ctrl/⌘+K belongs to the field. */
function isEditableTarget(target: EventTarget | null): boolean {
  if (!(target instanceof HTMLElement)) return false;
  if (target.isContentEditable || target instanceof HTMLTextAreaElement || target instanceof HTMLSelectElement) return true;
  return target instanceof HTMLInputElement && !['checkbox', 'radio', 'button', 'submit', 'reset', 'range', 'color', 'file', 'image'].includes(target.type);
}

const pcfLink = (projectId: string, hit: CommentSearchHit) =>
  '/pcf/' + encodeURIComponent(projectId) + '/' + encodeURIComponent(hit.drawingId) + '#comment=' + encodeURIComponent(hit.commentId);

const statusClass = (value: string) => {
  const low = value.toLowerCase();
  return 'statusBadge ' + (low === 'closed' ? 'statusBadge--closed' : low === 'open' ? 'statusBadge--open' : 'statusBadge--neutral');
};
const statusLabel = (value: string) => value ? value.charAt(0).toUpperCase() + value.slice(1) : 'Unknown';
const fieldLabel: Record<CommentSearchHit['field'], string> = { owner: 'Owner comment', reply: 'Builder reply', other: 'Comment' };

function readIncludeOthers(): boolean {
  try { return localStorage.getItem(INCLUDE_OTHERS_KEY) === '1'; } catch { return false; }
}

/** Wraps every occurrence of the search terms in <mark>, case-insensitively. */
export function highlightTerms(text: string, terms: string[]): React.ReactNode[] {
  const needles = terms.filter(Boolean).sort((a, b) => b.length - a.length).map(term => term.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'));
  if (!needles.length || !text) return [text];
  const pattern = new RegExp('(' + needles.join('|') + ')', 'giu');
  return text.split(pattern).map((part, index) => index % 2 ? <mark key={index} className="gsMark">{part}</mark> : part);
}

function SearchDialog({ projectId, projectName, onClose }: { projectId: string; projectName: string; onClose: () => void }) {
  const [query, setQuery] = useState('');
  const [includeOthers, setIncludeOthers] = useState(readIncludeOthers);
  const [result, setResult] = useState<CommentSearchResponse | null>(null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [canRetry, setCanRetry] = useState(false);
  const submit = useRef<(() => void) | null>(null);
  const inputRef = useRef<HTMLInputElement>(null);
  const resultsRef = useRef<HTMLDivElement>(null);
  const trimmed = query.replace(/\s+/g, ' ').trim();
  const tooShort = Array.from(trimmed).length < SEARCH_MIN_LENGTH;

  // The parent dialog's showModal() runs after this child's effects and moves focus; focus the input afterwards.
  useEffect(() => { const frame = requestAnimationFrame(() => inputRef.current?.focus()); return () => cancelAnimationFrame(frame); }, []);
  useEffect(() => {
    try { localStorage.setItem(INCLUDE_OTHERS_KEY, includeOthers ? '1' : '0'); } catch { /* Storage may be unavailable. */ }
  }, [includeOthers]);

  useEffect(() => {
    if (tooShort) { setResult(null); setError(null); setLoading(false); setCanRetry(false); return; }
    const controller = new AbortController();
    setLoading(true);
    setError(null);
    setCanRetry(false);
    // Enter can flush a pending debounce or retry a failure, never duplicate an in-flight read.
    const run = () => {
      clearTimeout(timer);
      submit.current = null;
      setCanRetry(false);
      setLoading(true);
      setError(null);
      searchComments(trimmed, projectId, includeOthers, controller.signal)
        .then(data => {
          if (controller.signal.aborted) return;
          setResult(data);
          if (data.failedProjects.length || data.partialProjects?.length) {
            submit.current = run;
            setCanRetry(true);
          }
        })
        .catch(reason => {
          if (controller.signal.aborted) return;
          submit.current = run;
          setCanRetry(true);
          setResult(null);
          setError(reason instanceof Error ? reason.message : String(reason));
        })
        .finally(() => { if (!controller.signal.aborted) setLoading(false); });
    };
    const timer = setTimeout(run, includeOthers ? ALL_DEBOUNCE_MS : DEBOUNCE_MS);
    submit.current = run;
    return () => { submit.current = null; clearTimeout(timer); controller.abort(); };
  }, [trimmed, tooShort, projectId, includeOthers]);

  const retryButton = (
    <button
      type="button"
      className="nbLinkButton"
      onClick={() => submit.current?.()}
      disabled={loading || !canRetry}
    >
      Retry
    </button>
  );

  const totalMatches = useMemo(() => result?.projects.reduce((sum, project) => sum + project.total, 0) ?? 0, [result]);

  // Arrow keys move between the input and result links; Tab order is unchanged.
  const moveFocus = (event: React.KeyboardEvent) => {
    if (event.key !== 'ArrowDown' && event.key !== 'ArrowUp') return;
    const links: HTMLAnchorElement[] = resultsRef.current ? Array.from(resultsRef.current.querySelectorAll<HTMLAnchorElement>('a.gsHit')) : [];
    if (!links.length) return;
    event.preventDefault();
    const index = links.indexOf(document.activeElement as HTMLAnchorElement);
    if (event.key === 'ArrowDown') links[index < 0 ? 0 : Math.min(index + 1, links.length - 1)].focus();
    else if (index <= 0) inputRef.current?.focus();
    else links[index - 1].focus();
  };

  return (
    <WorkspaceDialog eyebrow="Global search" title="Search technical comments" wide hideCancel onClose={onClose}>
      <div className="gsPanel" onKeyDown={moveFocus}>
        <div className="gsControls">
          <label className="searchField gsField">
            <Search size={14} className="searchFieldIcon" aria-hidden="true" />
            <input
              ref={inputRef}
              type="search"
              className="searchFieldInput gsInput"
              value={query}
              onChange={event => setQuery(event.target.value)}
              onKeyDown={event => {
                if (event.key !== 'Enter' || event.nativeEvent.isComposing || tooShort) return;
                event.preventDefault();
                submit.current?.();
              }}
              placeholder="Comment or reply text, drawing no., tag, person…"
              aria-label="Search technical comments"
              maxLength={200}
              autoComplete="off"
              spellCheck={false}
            />
            {query && (
              <button type="button" className="searchFieldClear" onClick={() => { setQuery(''); inputRef.current?.focus(); }} aria-label="Clear search">
                <X size={12} aria-hidden="true" />
              </button>
            )}
          </label>
          <label className="gsScope">
            <input type="checkbox" checked={includeOthers} onChange={event => setIncludeOthers(event.target.checked)} />
            <span>Include my other projects</span>
          </label>
        </div>
        <p className="gsHint">
          Searching <strong>{projectName}</strong>{includeOthers ? ' and every other project you can open (runs when you pause typing or press Enter)' : ''}. All words must match, in any round.
        </p>

        <div ref={resultsRef} className="gsResults" aria-live="polite" aria-busy={loading}>
          {tooShort ? (
            <p className="gsEmpty">Type at least {SEARCH_MIN_LENGTH} characters to search.</p>
          ) : error ? (
            <p className="gsError" role="alert">
              <AlertTriangle size={14} aria-hidden="true" style={{ flexShrink: 0 }} />
              <span>Search failed: {error} — press Enter or {retryButton}.</span>
            </p>
          ) : !result ? (
            <p className="gsEmpty"><Loader2 size={14} className="gsSpin" aria-hidden="true" /> Searching…</p>
          ) : (
            <>
              <p className="gsSummary">
                {loading && <Loader2 size={12} className="gsSpin" aria-hidden="true" />}
                {totalMatches === 1 ? '1 comment' : totalMatches + ' comments'} found
                {result.scope === 'all' ? ' in ' + result.searchedProjects + (result.searchedProjects === 1 ? ' project' : ' projects') : ''}
              </p>
              {result.failedProjects.length > 0 && (
                <p className="gsError" role="alert">
                  <AlertTriangle size={14} aria-hidden="true" style={{ flexShrink: 0 }} />
                  <span>Could not search: {result.failedProjects.map(project => project.projectName).join(', ')} — press Enter or {retryButton}.</span>
                </p>
              )}
              {!!result.partialProjects?.length && (
                <p className="gsError" role="alert">
                  <AlertTriangle size={14} aria-hidden="true" style={{ flexShrink: 0 }} />
                  <span>
                    Search results are incomplete:{' '}
                    {result.partialProjects.map(project =>
                      project.projectName + ' has ' + project.unreadablePcfDrawings + ' unreadable PCF drawing' + (project.unreadablePcfDrawings === 1 ? '' : 's')
                    ).join('; ')} — press Enter or {retryButton}.
                  </span>
                </p>
              )}
              {result.projects.length === 0 && (
                <p className="gsEmpty">
                  {result.failedProjects.length > 0 || (result.partialProjects?.length ?? 0) > 0
                    ? 'No matches in the comments that could be read.'
                    : <>No comments match “{result.query}”.</>}
                </p>
              )}
              {result.projects.map(project => (
                <section key={project.projectId} className="gsGroup" aria-label={project.projectName}>
                  <header className="gsGroupHead">
                    <span className="gsGroupName">{project.projectName}</span>
                    {project.current && <span className="nbTag nbTag--accent">Current</span>}
                    <span className="gsGroupCount">
                      {project.results.length < project.total ? 'Showing ' + project.results.length + ' of ' + project.total : project.total + (project.total === 1 ? ' match' : ' matches')}
                    </span>
                  </header>
                  <ul className="gsList">
                    {project.results.map(hit => (
                      <li key={hit.drawingId + ':' + hit.commentId}>
                        <a className="gsHit" href={pcfLink(project.projectId, hit)} target="_blank" rel="noopener noreferrer" title="Open in PCF">
                          <span className="gsHitHead">
                            <span className="gsHitRef">{highlightTerms(hit.drawingNo || hit.drawingId, result.terms)} · #{hit.number}</span>
                            <span className={statusClass(hit.status)}>{statusLabel(hit.status)}</span>
                            <span className="gsHitRound">Round {roundToLetters(hit.round) || '—'}</span>
                            <span className="gsHitTitle">{highlightTerms(hit.drawingTitle, result.terms)}</span>
                            <ExternalLink size={12} className="gsHitOpen" aria-hidden="true" />
                          </span>
                          {hit.snippet && <span className="gsSnippet">{highlightTerms(hit.snippet, result.terms)}</span>}
                          <span className="gsHitMeta">
                            {[fieldLabel[hit.field] + (hit.snippetRound !== undefined && hit.snippetRound !== hit.round ? ' (Round ' + (roundToLetters(hit.snippetRound) || hit.snippetRound) + ')' : ''), hit.ownerName, hit.tags.join(', '), hit.updatedAt && safeFormatDate(hit.updatedAt, 'dd MMM yyyy')].filter(Boolean).join(' · ')}
                          </span>
                        </a>
                      </li>
                    ))}
                  </ul>
                  {project.results.length < project.total && <p className="gsMore">Refine the search to see the remaining {project.total - project.results.length}.</p>}
                </section>
              ))}
            </>
          )}
        </div>
      </div>
    </WorkspaceDialog>
  );
}

/** Top-bar trigger plus "/" and Ctrl/⌘+K shortcuts. Render only in KJX mode with an open project. */
export function GlobalSearch({ projectId, projectName }: { projectId: string; projectName: string }) {
  const [open, setOpen] = useState(false);
  useEffect(() => {
    const onKey = (event: KeyboardEvent) => {
      if (event.defaultPrevented || event.isComposing || isEditableTarget(event.target)) return;
      const ctrlK = (event.ctrlKey || event.metaKey) && !event.altKey && !event.shiftKey && event.key.toLowerCase() === 'k';
      // A bare "/" opens search too, as on GitHub; ignored while typing in a field.
      const slash = event.key === '/' && !event.ctrlKey && !event.metaKey && !event.altKey;
      if (ctrlK || slash) {
        event.preventDefault();
        setOpen(true);
      }
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, []);
  // Close when the project changes underneath the dialog (for example access was revoked).
  useEffect(() => { setOpen(false); }, [projectId]);
  return (
    <>
      <button
        type="button"
        className="paToolbarIcon"
        onClick={() => setOpen(true)}
        title="Search technical comments (/ or Ctrl+K)"
        aria-label="Search technical comments"
        aria-keyshortcuts="/ Control+K Meta+K"
        data-testid="global-search-button"
      >
        <Search size={18} strokeWidth={2.25} aria-hidden="true" focusable="false" />
      </button>
      {open && <SearchDialog projectId={projectId} projectName={projectName} onClose={() => setOpen(false)} />}
    </>
  );
}
