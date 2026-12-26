import type { RouteContext, Router } from './router.ts';
import { requestUser } from './identity.ts';
import { requireProjectAccess } from './project-membership.ts';
import { fail, safeId } from './pcf-model.ts';
import type { ProjectWriter } from './project-write.ts';
import { coordinatedTransaction } from './commit-hooks.ts';
import { writeAudit } from './audit.ts';
import { readDrawing } from './drawing-revision.ts';
import { transitionDrawingStatus } from './drawing-status.ts';
import { sameTrackerSnapshot, trackerSnapshot, type TrackerSnapshot } from './round-signoffs.ts';
import type { ReviewStatus } from '../../lib/drawing-status.ts';

type SavedState = { status: ReviewStatus; currentRound: string; reviewDeadline: string | null };
type CalendarWarning = { calendarUnavailable: boolean; missingYears: number[] };
type RowReceipt = { id: string; before: SavedState; afterRev: string; documentRev: number | null; history: number; generatedRegisterId?: string; trackerBefore?: TrackerSnapshot; trackerAfter?: TrackerSnapshot };
const statuses: readonly ReviewStatus[] = ['Pending', 'Reviewing', 'Waiting Reply', 'Approved'];

export function registerBulkStatusRoutes(router: Router, writer: ProjectWriter) {
  const handle = async (ctx: RouteContext, undo: boolean) => {
    const project = safeId(ctx.params[0]);
    const body = await ctx.json();
    const batchId = String(body.batchId || '');
    if (!/^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/i.test(batchId)) fail('Invalid bulk status batch ID');
    const user = router.kjx ? requestUser(ctx.request) : undefined;
    const { storage, realtime } = writer;
    const db = storage.db;
    const receipt = (action: string) => {
      const found = db.prepare("SELECT actor_id,detail FROM audit_log WHERE project_id=? AND table_name='bulk_status' AND row_id=? AND action=? ORDER BY id DESC LIMIT 1").get(project, batchId, action);
      if (!found) return null;
      if (found.actor_id !== (user?.id ?? null)) fail('Bulk batch belongs to another editor', 403);
      return JSON.parse(String(found.detail)) as { input: string; rows: RowReceipt[]; calendarWarning?: CalendarWarning };
    };
    const prior = receipt('APPLY');
    if (undo && !prior) fail('The bulk operation has not been saved or no longer exists', 404);
    if (!undo && (!(statuses as readonly string[]).includes(body.status) || !Array.isArray(body.rows) || !body.rows.length || body.rows.length > 500)) fail('Choose a status and between 1 and 500 drawings');
    const requestRows: { id: string; rev?: string }[] = undo ? prior!.rows.map(({ id }) => ({ id })) : body.rows.map((item: any) => {
      if (!item || typeof item.id !== 'string' || typeof item.rev !== 'string' || !/^[0-9a-f]{16}$/i.test(item.rev)) fail('Every drawing needs a saved revision');
      return { id: safeId(item.id), rev: item.rev };
    });
    const ids = requestRows.map(({ id }) => id);
    if (new Set(ids).size !== ids.length) fail('Drawings must not be repeated');
    const input = undo ? prior!.input : JSON.stringify([body.status, [...requestRows].sort((a, b) => a.id.localeCompare(b.id))]);
    const visibleRow = (id: string) => {
      if (!db.prepare('SELECT 1 FROM drawings WHERE project_id=? AND id=? AND COALESCE(_deleted,0)=0').get(project,id)) return null;
      return readDrawing(db, project, id);
    };
    const revision = (id: string) => {
      const doc = db.prepare('SELECT rev FROM pcf_index WHERE project_id=? AND drawing_id=?').get(project,id);
      const history = db.prepare('SELECT COALESCE(MAX(rowid),0) AS last FROM drawing_status_history WHERE drawing_id=?').get(id);
      return { documentRev: doc ? Number(doc.rev) : null, history: Number(history?.last || 0) };
    };
    return Response.json(await storage.serialMany(project, ids, () => coordinatedTransaction(db,'bulk_status', hooks => {
      if (!db.prepare('SELECT 1 FROM projects WHERE id=?').get(project)) fail('Project not found',404);
      if (router.kjx) requireProjectAccess(db,project,user);
      const applied = receipt('APPLY');
      if (applied && applied.input !== input) fail('Bulk batch ID was used with different drawings',409);
      // A replayed apply reports the calendar gaps its original transition hit, like a replayed save.
      if (undo ? receipt('UNDO') : applied) return { drawings: ids.map(visibleRow).filter(Boolean), ...(!undo && applied?.calendarWarning ? { calendarWarning: applied.calendarWarning } : {}) };

      // Validate every row before making any write. The audit revision detects an
      // intervening status change even if the visible state later returned to its old value.
      const plans = requestRows.map(({ id, rev }, i) => {
        const row = visibleRow(id);
        const auditRow = undo ? applied!.rows[i] : undefined;
        const current = revision(id);
        if (!row || (undo ? row.rev !== auditRow!.afterRev || current.documentRev !== auditRow!.documentRev || current.history !== auditRow!.history : row.rev !== rev || row.status === body.status))
          fail('At least one drawing changed. Refresh and review the batch before retrying.',409);
        // Undoing a round change would put old sign-offs back over a new round; refuse once someone signed the new round.
        if (undo && auditRow!.trackerAfter !== undefined && !sameTrackerSnapshot(trackerSnapshot(db, project, id), auditRow!.trackerAfter))
          fail('A new sign-off was recorded in the new review round. Refresh and review before undoing.',409);
        return { id, row, current, auditRow };
      });
      const receipts: RowReceipt[] = [];
      const transitionAll = () => { for (const { id, row, current, auditRow } of plans) {
        const before: SavedState = { status: row.status, currentRound: row.currentRound || 'A', reviewDeadline: row.reviewDeadline ?? null };
        const trackerBefore = undo ? undefined : trackerSnapshot(db, project, id);
        const upstream = !undo && current.documentRev !== null
          ? new Set(storage.load(project,id).data.roundRegister.map((reg: any) => reg.id))
          : null;
        transitionDrawingStatus(storage, realtime, project, id, undo ? auditRow!.before.status : body.status,
          undo ? 'Bulk status undo' : 'Bulk status', undefined, hooks, undo ? { ...auditRow!.before, generatedRegisterId: auditRow!.generatedRegisterId, tracker: auditRow!.trackerBefore } : undefined);
        if (!undo) {
          const after = visibleRow(id)!;
          const created = upstream && storage.load(project,id).data.roundRegister.find((reg: any) => !upstream.has(reg.id));
          // When this step entered a new round, keep both sign-off snapshots so Undo can restore them safely.
          const roundChanged = String(after.currentRound || 'A') !== String(before.currentRound || 'A');
          receipts.push({ id, before, afterRev: after.rev, ...revision(id), ...(created ? { generatedRegisterId: created.id } : {}), ...(roundChanged ? { trackerBefore, trackerAfter: trackerSnapshot(db, project, id) } : {}) });
        }
      } };
      // Same semantics as a project save: deadlines that fell back to project holidays
      // (calendar never synced, or years the company calendar has no entries for).
      // Undo restores saved deadlines and computes none, so it never warns.
      const calendarWarning: CalendarWarning | null = storage.calendar ? storage.calendar.collect(transitionAll).warning : (transitionAll(), null);
      const warned = !undo && calendarWarning ? { calendarWarning } : {};
      writeAudit(db,{table:'bulk_status',rowId:batchId,projectId:project,action:undo ? 'UNDO' : 'APPLY',detail:{input,rows:receipts,...warned}});
      return { drawings: ids.map(visibleRow).filter(Boolean), ...warned };
    })));
  };
  const applyPattern = /^\/api\/projects\/([^/]+)\/bulk-status$/;
  const undoPattern = /^\/api\/projects\/([^/]+)\/bulk-status\/undo$/;
  router.add({ pattern: applyPattern, methods:['POST'], admin:true, policies:[{method:'POST',capability:'drawing.update'}], handle:ctx=>handle(ctx,false) });
  router.add({ pattern: undoPattern, methods:['POST'], admin:true, policies:[{method:'POST',capability:'drawing.update'}], handle:ctx=>handle(ctx,true) });
}
