import { createHash } from 'node:crypto';
import type { DatabaseSync } from 'node:sqlite';
import type { Router } from './router.ts';
import { requestUser } from './identity.ts';
import { requireProjectAccess } from './project-membership.ts';
import { fail, safeId } from './pcf-model.ts';
import type { ProjectWriter } from './project-write.ts';
import { afterCommit, coordinatedTransaction } from './commit-hooks.ts';
import { writeAudit } from './audit.ts';
import { readDrawing } from './drawing-revision.ts';
import { transitionDrawingStatus } from './drawing-status.ts';
import { getProjectDrawings } from './project-read.ts';
import { MAX_SEND_ALL_DRAWINGS, type SendAllRow } from '../../lib/send-all.ts';

const UUID = /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/i;
const RECEIPT_TABLE = 'send_all';
const RECEIPT_ACTION = 'COMMIT';
const DISCARD_ACTION = 'DISCARD';

// Archive request hash used by pcf_export_batches (order-sensitive, exactly like exports/batch).
export function sendAllArchiveHash(ids: string[]) {
  return createHash('sha256').update(JSON.stringify(ids)).digest('hex');
}

// The request identity is ordered, exactly like the archive hash and its history: a reordered retry
// is a different request and is refused instead of committing once and then failing to re-download.
function sendAllRequestHash(rows: SendAllRow[]) {
  return createHash('sha256').update(JSON.stringify(rows)).digest('hex');
}

export type SendAllResult = { success: true; drawings: any[]; reviewTracker: Record<string, any> };
export type SendAllReceipt = { actorId: string | null; requestHash: string; rows: SendAllRow[]; result: SendAllResult };

// Receipts live in audit_log beside the operator recorded by writeAudit, so a retry reads the
// original outcome without touching drawings, checks, history or notifications again.
export function findSendAllReceipt(db: DatabaseSync, project: string, batchId: string): SendAllReceipt | null {
  const row: any = db.prepare('SELECT actor_id,detail FROM audit_log WHERE project_id=? AND table_name=? AND row_id=? AND action=? ORDER BY id DESC LIMIT 1').get(project, RECEIPT_TABLE, batchId, RECEIPT_ACTION);
  if (!row) return null;
  const detail = JSON.parse(String(row.detail));
  return { actorId: row.actor_id ?? null, requestHash: String(detail.requestHash), rows: detail.rows, result: detail.result };
}

// A discarded batch ID is closed for good: a delayed POST that reaches the server after the user
// discarded the batch must not commit it behind their back.
function sendAllDiscarded(db: DatabaseSync, project: string, batchId: string) {
  return !!db.prepare('SELECT 1 FROM audit_log WHERE project_id=? AND table_name=? AND row_id=? AND action=? LIMIT 1').get(project, RECEIPT_TABLE, batchId, DISCARD_ACTION);
}

// Old pages run Send All as a project PATCH: move ready drawings to Waiting Reply/Approved and clear
// their checks in one request, then pack. Reject only that shape above the new limit, so a legacy tab
// can never half-apply a batch that packing refuses. Ordinary bulk status edits, tracker saves and
// imports are not shaped like this and keep their original semantics.
export function legacySendAllOverLimit(body: any): boolean {
  if (!body || typeof body !== 'object') return false;
  const updates: any[] = Array.isArray(body.updatedDrawings) ? body.updatedDrawings : [];
  const tracker = body.reviewTracker && typeof body.reviewTracker === 'object' && !Array.isArray(body.reviewTracker) ? body.reviewTracker : null;
  if (!tracker) return false;
  const counted = new Set<string>();
  for (const item of updates) {
    if (!item || typeof item !== 'object') continue;
    const id = item.id;
    if (typeof id !== 'string' || counted.has(id)) continue;
    const status = item.changes && typeof item.changes === 'object' && !Array.isArray(item.changes) ? item.changes.status : item.status;
    if (status !== 'Waiting Reply' && status !== 'Approved') continue;
    const entry = tracker[id];
    if (!entry || typeof entry !== 'object' || Array.isArray(entry)) continue;
    const clearsCheck = Object.values(entry).some((info: any) => info && typeof info === 'object' && !info.done);
    if (!clearsCheck) continue;
    counted.add(id);
    if (counted.size > MAX_SEND_ALL_DRAWINGS) return true;
  }
  return false;
}

export function registerSendAllRoutes(router: Router, writer: ProjectWriter) {
  router.add({ pattern: /^\/api\/projects\/([^/]+)\/send-all$/, methods: ['POST'], admin: true, policies: [{ method: 'POST', capability: 'drawing.update' }], handle: async ctx => {
    const project = safeId(ctx.params[0]);
    const body = await ctx.json();
    const batchId = body.batchId;
    if (typeof batchId !== 'string' || !UUID.test(batchId)) fail('Invalid Send All batch ID');
    if (!Array.isArray(body.rows) || body.rows.length === 0 || body.rows.length > MAX_SEND_ALL_DRAWINGS) fail('Send All requires between 1 and ' + MAX_SEND_ALL_DRAWINGS + ' drawings');
    const rows: SendAllRow[] = body.rows.map((item: any) => {
      if (!item || typeof item !== 'object' || Array.isArray(item)) fail('Invalid Send All row');
      if (typeof item.rev !== 'string' || !item.rev) fail('Every drawing needs a saved revision');
      if (typeof item.currentRound !== 'string' || !item.currentRound) fail('Every drawing needs its current round');
      if (typeof item.approved !== 'boolean') fail('Every drawing needs its approval flag');
      return { id: safeId(item.id), rev: item.rev, currentRound: item.currentRound, approved: item.approved };
    });
    const ids = rows.map(row => row.id);
    if (new Set(ids).size !== ids.length) fail('Drawings must not be repeated');
    const user = router.kjx ? requestUser(ctx.request) : undefined;
    const requestHash = sendAllRequestHash(rows);
    const { storage, realtime } = writer;
    const db = storage.db;
    const result = await storage.serialMany(project, ids, () => coordinatedTransaction(db, 'send_all', hooks => {
      if (!db.prepare('SELECT 1 FROM projects WHERE id=?').get(project)) fail('Project not found', 404);
      if (router.kjx) requireProjectAccess(db, project, user);
      // A repeated batch ID only replays its original receipt: no state, checks, history or events.
      const receipt = findSendAllReceipt(db, project, batchId);
      if (receipt) {
        if (receipt.actorId !== (user?.id ?? null)) fail('Send All batch belongs to another editor', 403);
        if (receipt.requestHash !== requestHash) fail('Send All batch ID was used with a different request', 409);
        return receipt.result;
      }
      // An archive that predates this protocol (no receipt) is only re-downloadable through the export
      // endpoint; a new Send All must never claim it, even when it lists the same drawings.
      if (db.prepare('SELECT 1 FROM pcf_export_batches WHERE project_id=? AND batch_id=?').get(project, batchId)) fail('Send All batch ID already belongs to an export archive', 409);
      if (sendAllDiscarded(db, project, batchId)) throw Object.assign(new Error('This Send All batch was discarded; prepare a new batch.'), { status: 409, body: { code: 'SEND_ALL_DISCARDED' } });

      const trackerStmt = db.prepare('SELECT reviewer_id,done FROM review_tracker WHERE project_id=? AND drawing_id=? AND IFNULL(_deleted,0)!=1');
      const plans = rows.map(row => {
        const live = db.prepare('SELECT 1 FROM drawings WHERE project_id=? AND id=? AND COALESCE(_deleted,0)=0').get(project, row.id);
        const drawing = live ? readDrawing(db, project, row.id) : null;
        if (!drawing) return { row, drawing: null as Record<string, any> | null, problems: ['drawing'] };
        const problems: string[] = [];
        if (drawing.rev !== row.rev) problems.push('rev');
        if (String(drawing.currentRound ?? 'A') !== row.currentRound) problems.push('round');
        if (drawing.status !== 'Reviewing') problems.push('status');
        const done = new Map<string, boolean>();
        for (const entry of trackerStmt.all(project, row.id) as any[]) done.set(String(entry.reviewer_id), Boolean(entry.done));
        const assignees: string[] = (drawing.assignees || []).map(String);
        if (!assignees.length) problems.push('assignees');
        else if (assignees.some(person => !done.get(person))) problems.push('signoff');
        if ((done.get('__approved__') ?? false) !== row.approved) problems.push('apr');
        return { row, drawing: drawing as Record<string, any> | null, problems };
      });
      // Validate every row before writing anything: one stale row leaves the whole batch untouched.
      const conflicts = plans.filter(plan => plan.problems.length);
      if (conflicts.length) throw Object.assign(new Error('Send All conflicts with the current review state. Refresh the affected drawings and review the batch before retrying.'), {
        status: 409, body: { code: 'SEND_ALL_CONFLICT', conflicts: conflicts.map(({ row, drawing, problems }) => ({ id: row.id, customId: drawing?.customId ?? '', fields: problems, current: drawing })) },
      });

      const actor = { clientId: 'send-all', clientName: user?.name || 'Send All', ip: '' };
      // Soft-deleted tracker rows stay out of the judgment, the response and the clearing.
      const clearTracker = db.prepare('UPDATE review_tracker SET done=0,done_at=NULL WHERE project_id=? AND drawing_id=? AND IFNULL(_deleted,0)!=1');
      for (const { row } of plans) {
        transitionDrawingStatus(storage, realtime, project, row.id, row.approved ? 'Approved' : 'Waiting Reply', 'Send All (' + batchId + ')', actor, hooks);
        clearTracker.run(project, row.id);
        afterCommit(hooks, () => realtime.projectChanged(project, row.id, ['reviewTracker']));
      }
      const view = getProjectDrawings(db, project, ids)!;
      const byId = new Map(view.drawings.map(drawing => [String(drawing.id), drawing]));
      const committed: SendAllResult = { success: true, drawings: ids.map(id => byId.get(id)).filter(Boolean), reviewTracker: view.reviewTracker };
      writeAudit(db, { table: RECEIPT_TABLE, rowId: batchId, projectId: project, action: RECEIPT_ACTION, detail: { requestHash, rows, result: committed } });
      return committed;
    }));
    return Response.json(result);
  } });

  // Discarding an unconfirmed batch must ask the server first: the POST may have committed while its
  // response was lost. One transaction either returns the committed receipt (the client then keeps the
  // batch and packs it) or records a discard marker that makes every later POST with this ID a 409.
  router.add({ pattern: /^\/api\/projects\/([^/]+)\/send-all\/([^/]+)\/discard$/, methods: ['POST'], admin: true, policies: [{ method: 'POST', capability: 'drawing.update' }], handle: async ctx => {
    const project = safeId(ctx.params[0]);
    const batchId = ctx.params[1];
    if (!UUID.test(batchId)) fail('Invalid Send All batch ID');
    const user = router.kjx ? requestUser(ctx.request) : undefined;
    const db = writer.storage.db;
    const result = coordinatedTransaction(db, 'send_all_discard', () => {
      if (!db.prepare('SELECT 1 FROM projects WHERE id=?').get(project)) fail('Project not found', 404);
      if (router.kjx) requireProjectAccess(db, project, user);
      const receipt = findSendAllReceipt(db, project, batchId);
      if (receipt) {
        if (receipt.actorId !== (user?.id ?? null)) fail('Send All batch belongs to another editor', 403);
        return { discarded: false as const, committed: receipt.result };
      }
      if (db.prepare('SELECT 1 FROM pcf_export_batches WHERE project_id=? AND batch_id=?').get(project, batchId)) fail('Send All batch ID already belongs to an export archive', 409);
      if (!sendAllDiscarded(db, project, batchId)) writeAudit(db, { table: RECEIPT_TABLE, rowId: batchId, projectId: project, action: DISCARD_ACTION, detail: {} });
      return { discarded: true as const };
    });
    return Response.json(result);
  } });
}