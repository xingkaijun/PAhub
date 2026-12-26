import type { DatabaseSync } from 'node:sqlite';
import { fail } from './pcf-model.ts';

export type TrackerMark = { done: boolean; doneAt: string | null };
export type TrackerSnapshot = Record<string, TrackerMark>;

export const roundLabelOf = (value: unknown) => String(value || 'A');

// Sign-offs of one drawing, keyed by reviewer (the APR marker is the '__approved__' reviewer).
export function trackerSnapshot(db: DatabaseSync, projectId: string, drawingId: string): TrackerSnapshot {
  const rows = db.prepare('SELECT reviewer_id, done, done_at FROM review_tracker WHERE project_id=? AND drawing_id=? AND IFNULL(_deleted,0)!=1 ORDER BY reviewer_id')
    .all(projectId, drawingId) as Array<{ reviewer_id?: unknown; done?: unknown; done_at?: unknown }>;
  const snapshot: TrackerSnapshot = {};
  for (const row of rows) snapshot[String(row.reviewer_id)] = { done: !!Number(row.done), doneAt: row.done_at == null ? null : String(row.done_at) };
  return snapshot;
}

export function sameTrackerSnapshot(a: TrackerSnapshot | undefined, b: TrackerSnapshot | undefined): boolean {
  if (!a || !b) return a === b;
  const keysA = Object.keys(a).sort(), keysB = Object.keys(b).sort();
  if (keysA.length !== keysB.length) return false;
  for (let i = 0; i < keysA.length; i++) {
    const key = keysA[i];
    if (key !== keysB[i] || !!a[key].done !== !!b[key].done || (a[key].doneAt ?? null) !== (b[key].doneAt ?? null)) return false;
  }
  return true;
}

export function hasActiveSignoff(snapshot: TrackerSnapshot): boolean {
  return Object.values(snapshot).some(mark => mark.done || !!mark.doneAt);
}

// Clears every old-round completion flag and timestamp, including APR. Runs in the caller's transaction.
export function clearRoundSignoffs(db: DatabaseSync, projectId: string, drawingId: string): TrackerSnapshot {
  const before = trackerSnapshot(db, projectId, drawingId);
  if (hasActiveSignoff(before)) {
    db.prepare('UPDATE review_tracker SET done=0,done_at=NULL WHERE project_id=? AND drawing_id=? AND (COALESCE(done,0)!=0 OR done_at IS NOT NULL)')
      .run(projectId, drawingId);
  }
  return before;
}

// Puts a recorded snapshot back after an Undo restores the previous round. Runs in the caller's transaction.
export function restoreRoundSignoffs(db: DatabaseSync, projectId: string, drawingId: string, snapshot: TrackerSnapshot) {
  const current = trackerSnapshot(db, projectId, drawingId);
  for (const reviewer of Object.keys(current)) {
    if (!Object.hasOwn(snapshot, reviewer))
      db.prepare('DELETE FROM review_tracker WHERE project_id=? AND drawing_id=? AND reviewer_id=?').run(projectId, drawingId, reviewer);
  }
  const upsert = db.prepare('INSERT INTO review_tracker(project_id,drawing_id,raw_drawing_ref,reviewer_id,done,done_at) VALUES(?,?,?,?,?,?) ON CONFLICT(project_id,drawing_id,reviewer_id) DO UPDATE SET done=excluded.done,done_at=excluded.done_at');
  for (const [reviewer, mark] of Object.entries(snapshot)) upsert.run(projectId, drawingId, drawingId, reviewer, mark.done ? 1 : 0, mark.doneAt ?? null);
}

// Round-scoped tracker writes carry the round their page loaded. A late click from an old round is rejected.
export function assertTrackerRounds(db: DatabaseSync, projectId: string, data: Record<string, unknown>, expectedRounds: Record<string, unknown>) {
  if (!expectedRounds || typeof expectedRounds !== 'object' || Array.isArray(expectedRounds)) fail('Invalid expected review rounds');
  const stale: string[] = [];
  for (const drawingId of Object.keys(data)) {
    if (!Object.hasOwn(expectedRounds, drawingId)) fail('Missing expected review round');
    const expected = expectedRounds[drawingId];
    if (typeof expected !== 'string' && typeof expected !== 'number') fail('Invalid expected review round');
    const row = db.prepare('SELECT current_round FROM drawings WHERE project_id=? AND id=? AND COALESCE(_deleted,0)=0').get(projectId, drawingId) as { current_round?: unknown } | undefined;
    if (!row) continue;
    if (roundLabelOf(row.current_round) !== String(expected)) stale.push(drawingId);
  }
  if (stale.length) throw Object.assign(
    new Error('The review round changed. Reload the tracker before saving these sign-offs.'),
    { status: 409, body: { code: 'TRACKER_ROUND_STALE', drawingIds: stale } },
  );
}
