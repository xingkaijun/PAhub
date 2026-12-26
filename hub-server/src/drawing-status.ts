import { writeAudit } from './audit.ts';
import { afterCommit, type CommitHooks } from './commit-hooks.ts';
import { randomUUID } from 'node:crypto';
import { transitionReviewState, type ReviewStatus } from '../../lib/drawing-status.ts';
import { lettersToRound } from '../../lib/rounds.ts';
import { fail, type Actor } from './pcf-model.ts';
import type { PcfStorage } from './pcf-storage.ts';
import { getProjectConfiguration } from './project-read.ts';
import type { PcfRealtime } from './pcf-realtime.ts';
import { clearRoundSignoffs, hasActiveSignoff, restoreRoundSignoffs, roundLabelOf, type TrackerSnapshot } from './round-signoffs.ts';

// Caller holds storage.serial(projectId, drawingId). Used by a single Builder export that asks for it:
// only a drawing in Reviewing moves to Waiting Reply (its tracker checks are cleared, as Send All does);
// any other status is left alone, so exporting an Approved drawing never downgrades it.
export function markWaitingReplyOnExport(storage: PcfStorage, realtime: PcfRealtime, projectId: string, drawingId: string, exportId: string): string {
  const row: any = storage.db.prepare('SELECT status FROM drawings WHERE project_id=? AND id=? AND COALESCE(_deleted,0)=0').get(projectId, drawingId);
  if (!row) fail('Drawing not found', 404);
  if (row.status !== 'Reviewing') return `status unchanged (${row.status})`;
  transitionDrawingStatus(storage, realtime, projectId, drawingId, 'Waiting Reply', `Builder export (${exportId})`);
  clearRoundSignoffs(storage.db, projectId, drawingId);
  realtime.projectChanged(projectId, drawingId, ['status', 'tracker']);
  return 'Waiting Reply';
}

// Caller must hold storage.serial(projectId, drawingId). Builder imports already do.
// Entering a new review round clears every sign-off of the old round (including APR) in the
// same transaction and records what was cleared; Undo passes the snapshot back in `restore`.
export function transitionDrawingStatus(storage: PcfStorage, realtime: PcfRealtime, projectId: string, drawingId: string, status: ReviewStatus, source = 'app', actor: Actor = { clientId: 'drawing-status', clientName: source, ip: '' }, hooks?: CommitHooks, restore?: { status: ReviewStatus; currentRound: string; reviewDeadline: string | null; generatedRegisterId?: string; tracker?: TrackerSnapshot }) {
  if (!['Pending', 'Reviewing', 'Waiting Reply', 'Approved'].includes(status)) fail('Invalid drawing status');
  const db = storage.db;
  let row: any = db.prepare('SELECT * FROM drawings WHERE project_id=? AND id=? AND COALESCE(_deleted,0)=0').get(projectId, drawingId);
  if (!row) fail('Drawing not found', 404);
  const hasPcf = !!db.prepare('SELECT 1 FROM pcf_index WHERE project_id=? AND drawing_id=?').get(projectId, drawingId);
  if (hasPcf) { storage.load(projectId, drawingId); row = db.prepare('SELECT * FROM drawings WHERE project_id=? AND id=?').get(projectId, drawingId); }
  const cfg = getProjectConfiguration(db, projectId);
  const at = new Date();
  const state = restore || transitionReviewState({ status: row.status, currentRound: row.current_round, reviewDeadline: row.review_deadline }, status, { ...cfg, roundACycle: cfg.roundACycle ?? undefined, otherRoundsCycle: cfg.otherRoundsCycle ?? undefined }, at, storage.calendar?.current(), storage.calendar?.note);
  if (row.status === status) return state;
  const roundChanged = roundLabelOf(row.current_round) !== roundLabelOf(state.currentRound);
  const commit = () => {
    // With PCF, indexWrite is the only writer of current_round (and clears old sign-offs on round change).
    if (hasPcf) db.prepare('UPDATE drawings SET status=?,review_deadline=? WHERE project_id=? AND id=?').run(status, state.reviewDeadline, projectId, drawingId);
    else db.prepare('UPDATE drawings SET status=?,current_round=?,review_deadline=? WHERE project_id=? AND id=?').run(status, state.currentRound, state.reviewDeadline, projectId, drawingId);
    const roundChange = row.current_round !== state.currentRound ? ` | Round: ${row.current_round} -> ${state.currentRound}` : '';
    db.prepare('INSERT INTO drawing_status_history(id,drawing_id,content,created_at) VALUES(?,?,?,?)').run(randomUUID(), drawingId, `${restore ? "Undo bulk status:" : "Status:"} ${row.status} -> ${status}${roundChange}`, at.toISOString());
    const cleared = !hasPcf && roundChanged ? clearRoundSignoffs(db, projectId, drawingId) : undefined;
    writeAudit(db,{table:'drawings',rowId:drawingId,projectId,action:'STATUS',detail:{ customId: row.custom_id, drawingNo: row.drawing_no, from: row.status, to: status, round: { from: row.current_round, to: state.currentRound }, source, ...(cleared && hasActiveSignoff(cleared) ? { clearedSignoffs: cleared } : {}) },createdAt:at.toISOString()});
    db.prepare('UPDATE projects SET last_updated=? WHERE id=?').run(at.toISOString(), projectId);
  };
  if (hasPcf && row.current_round !== state.currentRound) {
    const result = storage.transitionRound(projectId, drawingId, lettersToRound(state.currentRound), actor, commit, hooks, restore?.generatedRegisterId);
    afterCommit(hooks, () => realtime.changed(projectId + '/' + drawingId, result, actor));
  } else {
    db.exec('SAVEPOINT drawing_status');
    try { commit(); db.exec('RELEASE drawing_status'); }
    catch (e) { db.exec('ROLLBACK TO drawing_status; RELEASE drawing_status'); throw e; }
  }
  // Undo of a round-changing bulk step restores the old round's recorded sign-offs after the round moved back.
  if (restore?.tracker) restoreRoundSignoffs(db, projectId, drawingId, restore.tracker);
  afterCommit(hooks, () => realtime.projectChanged(projectId, drawingId, roundChanged ? ['status', 'currentRound', 'reviewDeadline', 'reviewTracker'] : ['status', 'currentRound', 'reviewDeadline']));
  return state;
}
