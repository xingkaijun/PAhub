import type { Drawing } from '../types';

/** id -> display name for reviewers; assignees may be stored as either. */
export type NameOf = (assignee: string) => string | undefined;

/** One keyword against every field a person would search by, the same on every page. */
export function drawingMatchesTerm(d: Drawing, term: string, nameOf?: NameOf): boolean {
  const t = term.trim().toLowerCase();
  if (!t) return true;
  const has = (value: unknown) => typeof value === 'string' && value.toLowerCase().includes(t);
  return has(d.customId) || has(d.drawingNo) || has(d.title) || has(d.discipline) ||
    (d.assignees || []).some(a => has(a) || has(nameOf?.(a))) ||
    (d.remarks || []).some(r => has(r.content));
}

/** Search box syntax shared by Inventory and Review Tracker: '+' is AND, '/' is OR, AND binds tighter. */
export function drawingMatchesSearch(d: Drawing, text: string, nameOf?: NameOf): boolean {
  const raw = text.trim();
  if (!raw) return true;
  const groups = raw.split('/').map(g => g.trim()).filter(Boolean);
  if (!groups.length) return true;
  return groups.some(group => group.split('+').map(t => t.trim()).filter(Boolean).every(term => drawingMatchesTerm(d, term, nameOf)));
}
