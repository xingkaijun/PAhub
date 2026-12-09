import type { Drawing } from '../types';
import { personId, personName, type AssigneePerson } from './assignee-display';

/** Splits "a, b，c d" into tokens. */
export const splitTokens = (text: string) => text.split(/[,，\s]+/).map(s => s.trim()).filter(Boolean);

/**
 * Finds drawings by ID or drawing number. Exact matches win; `partial` also allows a unique
 * drawing number that contains the token. Tokens that match nothing (or several) are reported.
 */
export function resolveDrawings(drawings: Drawing[], tokens: string[], partial = false) {
  const found: Drawing[] = [], missing: string[] = [], ambiguous: string[] = [];
  for (const token of tokens) {
    const t = token.toLowerCase();
    const exact = drawings.filter(d => d.customId?.toLowerCase() === t || d.drawingNo?.toLowerCase() === t);
    if (exact.length > 1) { ambiguous.push(token); continue; }
    let hit = exact[0];
    if (!hit && partial) {
      const candidates = drawings.filter(d => d.drawingNo?.toLowerCase().includes(t));
      if (candidates.length === 1) hit = candidates[0];
      else if (candidates.length > 1) { ambiguous.push(token); continue; }
    }
    if (!hit) { missing.push(token); continue; }
    if (!found.includes(hit)) found.push(hit);
  }
  return { found, missing, ambiguous };
}

/**
 * Maps typed reviewer names to the value drawings store: the reviewer id when `byId`
 * (signed-in mode), else the reviewer's name. Unknown names are returned so nothing
 * gets assigned to someone who is not on the team.
 */
export function resolveReviewers(names: string[], people: AssigneePerson[], byId: boolean) {
  const values: string[] = [], unknown: string[] = [];
  for (const name of names) {
    const n = name.toLowerCase();
    const person = people.find(p => personId(p).toLowerCase() === n) || (() => {
      const byName = people.filter(p => personName(p).toLowerCase() === n);
      return byName.length === 1 ? byName[0] : undefined;
    })();
    if (!person) { unknown.push(name); continue; }
    const value = byId ? personId(person) : personName(person);
    if (!values.includes(value)) values.push(value);
  }
  return { values, unknown };
}

/** Removal also accepts a value that is on the drawing but no longer on the team, so old assignments can be cleaned up. */
export function matchesAssignee(value: string, typed: string, people: AssigneePerson[]) {
  const t = typed.toLowerCase();
  if (value.toLowerCase() === t) return true;
  const person = people.find(p => personId(p) === value);
  return !!person && personName(person).toLowerCase() === t;
}

export function describeMisses(missing: string[], ambiguous: string[] = []) {
  const parts = [];
  if (missing.length) parts.push(`not found: ${missing.join(', ')}`);
  if (ambiguous.length) parts.push(`matches several drawings: ${ambiguous.join(', ')}`);
  return parts.join('; ');
}
