import { writeAudit } from './audit.ts';
import { afterCommit, coordinatedTransaction, type CommitHooks } from './commit-hooks.ts';
import { randomUUID } from 'node:crypto';
import type { DatabaseSync } from 'node:sqlite';
import { fail, safeId } from './pcf-model.ts';
import { transitionDrawingStatus } from './drawing-status.ts';
import { getProjectConfiguration } from './project-read.ts';
import { calculateDeadline, projectDateKey, reviewCycleDays } from '../../lib/deadline.ts';
import { DRAWING_COLUMNS as columns, readDrawing } from './drawing-revision.ts';
import type { PcfStorage } from './pcf-storage.ts';
import type { PcfRealtime } from './pcf-realtime.ts';

const pcfFields = new Set(['version', 'currentRound', 'manualCommentsCount', 'manualOpenCommentsCount']);
const drawingStatuses = ['Pending', 'Reviewing', 'Waiting Reply', 'Approved'];
// Envelope keys of an app patch; never stored as drawing fields.
const envelopeKeys = ['baseRev', 'base', 'remarkOps', 'changes'];
function value(field: string, value: any) {
  if (['checked', 'checkedSynced'].includes(field)) return value ? 1 : 0;
  if (['manualCommentsCount', 'manualOpenCommentsCount'].includes(field)) return Number(value) || 0;
  if (['reviewDeadline', 'receivedDate', 'category', 'deadline'].includes(field)) return value ? String(value) : null;
  return String(value ?? '');
}

export type DrawingConflict = { id: string; customId?: string; fields: string[]; current: Record<string, any> | null };
export type SnapshotConflict = { id: string; customId?: string; fields: string[] };

const remarkKey = (r: any) => JSON.stringify([String(r?.content ?? ''), Number(r?.resolved) ? 1 : 0]);
const remarkSet = (list: any[]) => JSON.stringify((list || []).map(r => [String(r?.id ?? ''), remarkKey(r)]).sort((a, b) => (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0)));
function sameField(field: string, a: any, b: any): boolean {
  if (field === 'assignees') return JSON.stringify([...new Set((a || []).filter((x: any) => x != null).map(String))].sort()) === JSON.stringify([...new Set((b || []).filter((x: any) => x != null).map(String))].sort());
  if (field === 'remarks') return remarkSet(a) === remarkSet(b);
  if (field in columns) return value(field, a) === value(field, b);
  return JSON.stringify(a ?? null) === JSON.stringify(b ?? null);
}

function changesOf(input: any): Record<string, any> {
  if (input.changes !== undefined && (!input.changes || typeof input.changes !== 'object' || Array.isArray(input.changes))) fail('Invalid drawing changes');
  const changes = input.changes === undefined ? { ...input } : { ...input.changes };
  for (const key of envelopeKeys) delete changes[key];
  delete changes.rev;
  return changes;
}

function remarkOpsOf(input: any) {
  const ops = input.remarkOps;
  if (ops === undefined) return null;
  if (!ops || typeof ops !== 'object' || Array.isArray(ops)) fail('Invalid remarkOps');
  for (const key of ['add', 'update', 'remove']) if (ops[key] !== undefined && !Array.isArray(ops[key])) fail('Invalid remarkOps.' + key);
  return { add: ops.add || [], update: ops.update || [], remove: ops.remove || [] } as { add: any[]; update: any[]; remove: any[] };
}

// Optimistic concurrency check for one app patch. A patch without baseRev
// (new drawing, import, legacy client) is not checked. When the stored
// revision moved on, a field is accepted only if the server still holds the
// value the client started from, or already holds the client's new value.
export function drawingConflict(db: DatabaseSync, projectId: string, input: any): DrawingConflict | null {
  if (input?.baseRev === undefined || input.baseRev === null) return null;
  const id = safeId(String(input.id));
  const current = readDrawing(db, projectId, id);
  const changes = changesOf(input);
  if (!current) {
    // Deleted by someone else, unless the id belongs to another project (rejected by the writer).
    if (db.prepare('SELECT 1 FROM drawings WHERE id=?').get(id)) return null;
    return { id, customId: changes.customId, fields: ['deleted'], current: null };
  }
  if (String(input.baseRev) === current.rev) return null;
  const base = input.base && typeof input.base === 'object' ? input.base : {};
  const fields: string[] = [];
  for (const field of Object.keys(changes)) {
    if (['id', 'hasPcf', 'logs', 'statusHistory', 'currentRound'].includes(field)) continue;
    if (current.hasPcf && pcfFields.has(field)) continue;
    if (!(field in columns) && field !== 'assignees' && field !== 'remarks') continue;
    if (sameField(field, current[field], changes[field])) continue;
    if (field in base && sameField(field, current[field], base[field])) continue;
    fields.push(field);
  }
  const ops = remarkOpsOf(input);
  if (ops && !fields.includes('remarks')) {
    const byId = new Map<string, any>(current.remarks.map((r: any) => [String(r.id), r]));
    const stale = ops.update.some((op: any) => {
      const now = byId.get(String(op?.id));
      if (!now) return true; // edited a remark that was deleted meanwhile
      const mine = { content: op.content !== undefined ? op.content : now.content, resolved: op.resolved !== undefined ? op.resolved : now.resolved };
      if (remarkKey(now) === remarkKey(mine)) return false;
      return op.base !== undefined && remarkKey(now) !== remarkKey(op.base);
    }) || ops.remove.some((op: any) => {
      const now = byId.get(String(op?.id ?? op));
      return !!now && op?.base !== undefined && remarkKey(now) !== remarkKey(op.base); // deleting a remark someone edited meanwhile
    });
    if (stale) fields.push('remarks');
  }
  return fields.length ? { id, customId: current.customId || undefined, fields, current } : null;
}

// ---- Snapshot restore (whole-project / admin JSON import, never daily edits) ----

function hasValue(changes: Record<string, any>, field: string): boolean {
  return Object.hasOwn(changes, field) && changes[field] !== undefined;
}

function defaultValue(field: string): any {
  if (['manualCommentsCount', 'manualOpenCommentsCount', 'checked', 'checkedSynced'].includes(field)) return 0;
  if (['reviewDeadline', 'receivedDate', 'category', 'deadline'].includes(field)) return null;
  if (field === 'status') return 'Pending';
  if (field === 'currentRound') return 'A';
  return '';
}

type SnapshotHistory = { id: string; content: string; createdAt: string };
type SnapshotRemark = { id: string; content: string; createdAt: string; resolved: number };

const normalizeHistory = (list: any[]): SnapshotHistory[] => list.map((h: any) => ({ id: String(h?.id || randomUUID()), content: String(h?.content || ''), createdAt: String(h?.createdAt || new Date().toISOString()) }));
const normalizeRemarks = (list: any[]): SnapshotRemark[] => list.map((r: any) => ({ id: String(r?.id || randomUUID()), content: String(r?.content || ''), createdAt: String(r?.createdAt || new Date().toISOString()), resolved: r?.resolved ? 1 : 0 }));

function readChildren(db: DatabaseSync, id: string) {
  const assignees = db.prepare('SELECT reviewer_id FROM drawing_assignees WHERE drawing_id=?').all(id).map(row => String(row.reviewer_id));
  const remarks: SnapshotRemark[] = db.prepare("SELECT id,COALESCE(content,'') AS content,COALESCE(created_at,'') AS createdAt,resolved FROM drawing_remarks WHERE drawing_id=?").all(id).map(row => ({ id: String(row.id), content: String(row.content), createdAt: String(row.createdAt), resolved: Number(row.resolved) ? 1 : 0 }));
  const statusHistory: SnapshotHistory[] = db.prepare("SELECT id,COALESCE(content,'') AS content,COALESCE(created_at,'') AS createdAt FROM drawing_status_history WHERE drawing_id=? ORDER BY created_at,id").all(id).map(row => ({ id: String(row.id), content: String(row.content), createdAt: String(row.createdAt) }));
  return { assignees, remarks, statusHistory };
}

const byTimeThenId = (a: { id: string; createdAt: string }, b: { id: string; createdAt: string }) => a.createdAt < b.createdAt ? -1 : a.createdAt > b.createdAt ? 1 : a.id < b.id ? -1 : a.id > b.id ? 1 : 0;
const canonicalHistory = (rows: SnapshotHistory[]) => JSON.stringify(rows.map(r => ({ id: String(r.id), content: String(r.content ?? ''), createdAt: String(r.createdAt ?? '') })).sort(byTimeThenId));
const canonicalRemarks = (rows: SnapshotRemark[]) => JSON.stringify(rows.map(r => ({ id: String(r.id), content: String(r.content ?? ''), createdAt: String(r.createdAt ?? ''), resolved: Number(r.resolved) ? 1 : 0 })).sort((a, b) => a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
const canonicalSet = (items: string[]) => JSON.stringify([...new Set(items.map(String))].sort());

// Fields of a PCF drawing that a stale or same-round snapshot must not silently overwrite.
function pcfConflictFields(changes: Record<string, any>, owner: any): string[] {
  if (!owner) return [];
  const fields: string[] = [];
  for (const field of pcfFields) if (hasValue(changes, field) && value(field, changes[field]) !== value(field, owner[columns[field]] ?? defaultValue(field))) fields.push(field);
  if (hasValue(changes, 'status') && String(changes.status) !== String(owner.status ?? 'Pending')) fields.push('status');
  if (hasValue(changes, 'reviewDeadline') && value('reviewDeadline', changes.reviewDeadline) !== value('reviewDeadline', owner.review_deadline)) fields.push('reviewDeadline');
  return fields;
}

// Admin preflight: list PCF conflicts before any write so an overwrite can be rejected with 409.
export function snapshotPcfConflicts(db: DatabaseSync, projectId: string, drawing: any): string[] {
  const id = safeId(String(drawing?.id ?? ''));
  if (!db.prepare('SELECT 1 FROM pcf_index WHERE project_id=? AND drawing_id=?').get(projectId, id)) return [];
  const owner: any = db.prepare('SELECT * FROM drawings WHERE id=?').get(id);
  if (!owner || owner.project_id !== projectId) return [];
  const changes = changesOf(drawing);
  const fields = pcfConflictFields(changes, owner);
  if (hasValue(changes, 'statusHistory') && Array.isArray(changes.statusHistory)) {
    const existing = readChildren(db, id).statusHistory;
    if (canonicalHistory(normalizeHistory(changes.statusHistory)) !== canonicalHistory(existing)) fields.push('statusHistory');
  }
  return fields;
}

function writeAssignees(db: DatabaseSync, id: string, assignees: string[]) {
  db.prepare('DELETE FROM drawing_assignees WHERE drawing_id=?').run(id);
  const insert = db.prepare('INSERT INTO drawing_assignees(drawing_id,reviewer_id) VALUES(?,?)');
  for (const a of assignees) insert.run(id, a);
}

function writeSnapshotRemarks(db: DatabaseSync, projectId: string, id: string, remarks: SnapshotRemark[]) {
  const keep = new Set(remarks.map(r => r.id));
  for (const row of db.prepare('SELECT id FROM drawing_remarks WHERE drawing_id=?').all(id)) if (!keep.has(String(row.id))) db.prepare('DELETE FROM drawing_remarks WHERE id=? AND drawing_id=?').run(row.id, id);
  const insert = db.prepare('INSERT INTO drawing_remarks(id,project_id,drawing_id,content,created_at,resolved) VALUES(?,?,?,?,?,?) ON CONFLICT(id) DO UPDATE SET content=excluded.content,created_at=excluded.created_at,resolved=excluded.resolved WHERE drawing_remarks.drawing_id=excluded.drawing_id');
  for (const r of remarks) insert.run(r.id, projectId, id, r.content, r.createdAt, r.resolved);
}

// Reverse verification against the normalized snapshot, never against the readback row.
function verifyRestoredDrawing(db: DatabaseSync, id: string, expected: Record<string, any>, expectedHistory: SnapshotHistory[], expectedRemarks: SnapshotRemark[], expectedAssignees: string[]) {
  const actual: any = db.prepare('SELECT * FROM drawings WHERE id=?').get(id);
  const fields: string[] = [];
  if (!actual) fields.push('missing');
  else for (const [field, column] of Object.entries(columns)) {
    const wanted = expected[field] === undefined ? null : expected[field];
    const got = actual[column] === undefined ? null : actual[column];
    if (wanted !== got) fields.push(field);
  }
  const children = readChildren(db, id);
  if (canonicalSet(children.assignees) !== canonicalSet(expectedAssignees)) fields.push('assignees');
  if (canonicalRemarks(children.remarks) !== canonicalRemarks(expectedRemarks)) fields.push('remarks');
  if (canonicalHistory(children.statusHistory) !== canonicalHistory(expectedHistory)) fields.push('statusHistory');
  if (fields.length) fail('Snapshot restore verification failed for ' + id + ': ' + fields.join(', '), 409);
}

// One restore path for existing and new drawings. Non-PCF rows follow the snapshot verbatim
// (status, round, deadline, history) with no business transition. PCF rows keep authoritative
// PCF fields and never apply stale-round workflow fields; conflicts are returned to the caller.
function restoreSnapshot(storage: PcfStorage, realtime: PcfRealtime, projectId: string, id: string, changes: Record<string, any>, initialOwner: any, hooks?: CommitHooks) {
  const db = storage.db;
  const hasPcf = !!db.prepare('SELECT 1 FROM pcf_index WHERE project_id=? AND drawing_id=?').get(projectId, id);
  const pcfActor = { clientId: 'drawing-write', clientName: 'snapshot-import', ip: '' };
  let pcfSynced: ReturnType<PcfStorage['syncProjectFields']> = null;
  db.exec('SAVEPOINT snapshot_restore');
  try {
    let owner = initialOwner;
    if (!owner) {
      db.prepare("INSERT INTO drawings(id,project_id,status,current_round) VALUES(?,?,'Pending','A')").run(id, projectId);
      owner = db.prepare('SELECT * FROM drawings WHERE project_id=? AND id=?').get(projectId, id);
    }
    const before = readChildren(db, id);
    const conflicts = hasPcf ? pcfConflictFields(changes, owner) : [];
    const stalePcf = hasPcf && conflicts.length > 0;
    const expected: Record<string, any> = {};
    for (const field of Object.keys(columns)) expected[field] = owner[columns[field]] === undefined ? defaultValue(field) : owner[columns[field]];
    const updates: string[] = [];
    const pcfSync: { planNo?: string; planTitle?: string } = {};
    for (const field of Object.keys(columns)) {
      if (!hasValue(changes, field) || (hasPcf && pcfFields.has(field))) continue;
      if (field === 'status') {
        if (stalePcf) continue;
        expected.status = String(changes.status); updates.push(field); continue;
      }
      if (field === 'currentRound') {
        const round = String(changes.currentRound ?? '').trim();
        expected.currentRound = round || String(expected.currentRound || 'A'); updates.push(field); continue;
      }
      if (field === 'reviewDeadline') {
        if (stalePcf) continue;
        expected.reviewDeadline = value('reviewDeadline', changes.reviewDeadline); updates.push(field); continue;
      }
      expected[field] = value(field, changes[field]); updates.push(field);
      if (hasPcf && field === 'drawingNo') pcfSync.planNo = expected[field];
      if (hasPcf && field === 'title') pcfSync.planTitle = expected[field];
    }
    if (hasPcf) {
      if (pcfSync.planNo === String(owner.drawing_no ?? '')) delete pcfSync.planNo;
      if (pcfSync.planTitle === String(owner.title ?? '')) delete pcfSync.planTitle;
    }
    const hasAssignees = hasValue(changes, 'assignees');
    const expectedAssignees: string[] = hasAssignees ? Array.from(new Set<string>((changes.assignees as unknown[]).filter((x: unknown) => x != null).map((x: unknown) => String(x)))) : before.assignees;
    const hasRemarks = hasValue(changes, 'remarks');
    const expectedRemarks = hasRemarks ? normalizeRemarks(changes.remarks) : before.remarks;
    const hasHistory = hasValue(changes, 'statusHistory');
    let expectedHistory = before.statusHistory, historyMode: 'keep' | 'replace' = 'keep';
    if (hasHistory) {
      if (!hasPcf) {
        expectedHistory = normalizeHistory(changes.statusHistory); historyMode = 'replace';
      } else {
        const incoming = normalizeHistory(changes.statusHistory);
        const historyDiffers = canonicalHistory(incoming) !== canonicalHistory(before.statusHistory);
        if (historyDiffers && !conflicts.includes('statusHistory')) conflicts.push('statusHistory');
        if (!stalePcf && !historyDiffers) {
          historyMode = 'keep';
        }
      }
    }
    if (updates.length) db.prepare(`UPDATE drawings SET ${updates.map(f => columns[f] + '=?').join(',')} WHERE project_id=? AND id=?`).run(...updates.map(f => expected[f]), projectId, id);
    if (hasAssignees) writeAssignees(db, id, expectedAssignees);
    if (hasRemarks) writeSnapshotRemarks(db, projectId, id, expectedRemarks);
    if (historyMode === 'replace') {
      db.prepare('DELETE FROM drawing_status_history WHERE drawing_id=?').run(id);
      const insert = db.prepare('INSERT INTO drawing_status_history(id,drawing_id,content,created_at) VALUES(?,?,?,?) ON CONFLICT(id) DO NOTHING');
      for (const h of expectedHistory) insert.run(h.id, id, h.content, h.createdAt);
    }
    if (hasPcf && Object.keys(pcfSync).length) pcfSynced = storage.syncProjectFields(projectId, id, pcfSync, pcfActor, undefined, hooks);
    db.prepare('UPDATE projects SET last_updated=? WHERE id=?').run(new Date().toISOString(), projectId);
    verifyRestoredDrawing(db, id, expected, expectedHistory, expectedRemarks, expectedAssignees);
    db.exec('RELEASE snapshot_restore');
    if (pcfSynced) afterCommit(hooks, () => realtime.changed(projectId + '/' + id, pcfSynced, pcfActor));
    afterCommit(hooks, () => realtime.projectChanged(projectId, id, ['project-data']));
    const result: any = readDrawing(db, projectId, id)!;
    result.logs = changes.logs || [];
    return { ...result, __expected: { ...expected, assignees: expectedAssignees, remarks: expectedRemarks, statusHistory: expectedHistory }, ...(conflicts.length ? { __conflicts: conflicts } : {}) };
  } catch (e) { db.exec('ROLLBACK TO snapshot_restore; RELEASE snapshot_restore'); throw e; }
}

// A standalone drawing operation may include more than one PCF file write
// and additional SQL. Hold the drawing lock until the outer commit/rollback.
export function withDrawingWrite<T>(storage: PcfStorage, projectId: string, drawingId: unknown, work: (id: string, hooks: CommitHooks) => T): Promise<T> {
  const id = safeId(drawingId || randomUUID());
  safeId(projectId);
  return storage.serial(projectId, id, () =>
    coordinatedTransaction(storage.db, 'standalone_drawing', hooks => work(id, hooks)));
}

// Caller holds storage.serial(projectId, input.id). Synchronous, so a caller's
// enclosing SQLite savepoint covers every statement.
export function writeDrawingLocked(storage: PcfStorage, realtime: PcfRealtime, projectId: string, input: any, source = 'app', hooks?: CommitHooks) {
  const id = safeId(input.id);
  {
    const db = storage.db;
    const owner: any = db.prepare('SELECT * FROM drawings WHERE id=?').get(id);
    if (owner && owner.project_id !== projectId) fail('Drawing belongs to another project', 409);
    const changes = changesOf(input);
    const remarkOps = remarkOpsOf(input);
    const hasPcf = !!db.prepare('SELECT 1 FROM pcf_index WHERE project_id=? AND drawing_id=?').get(projectId, id);
    if (changes.status !== undefined && !drawingStatuses.includes(changes.status)) fail('Invalid drawing status');
    for (const field of ['assignees', 'remarks', 'statusHistory', 'logs']) if (changes[field] !== undefined && !Array.isArray(changes[field])) fail('Invalid ' + field);
    if (source === 'import' && !remarkOps) return restoreSnapshot(storage, realtime, projectId, id, changes, owner, hooks);
    const drawingNoChanged = Boolean(owner && hasPcf && changes.drawingNo !== undefined && String(changes.drawingNo ?? '') !== String(owner.drawing_no ?? ''));
    const titleChanged = Boolean(owner && hasPcf && changes.title !== undefined && String(changes.title ?? '') !== String(owner.title ?? ''));
    let pcfSynced: ReturnType<PcfStorage['syncProjectFields']> = null;
    const pcfActor = { clientId: 'drawing-write', clientName: source, ip: '' };
    for (const field of Object.keys(changes)) if (hasPcf && pcfFields.has(field)) delete changes[field];
    // Rounds of non-PCF drawings are also server-owned after creation.
    if (owner) delete changes.currentRound;
    const statusChanged = changes.status !== undefined && (owner ? changes.status !== owner.status : source !== 'import' && changes.status !== 'Pending');
    if (!owner && source !== 'import' && storage.calendar && changes.receivedDate && changes.category) {
      const config = getProjectConfiguration(db, projectId);
      if (config.disciplineDefaults[changes.discipline]) {
        if (!Number.isFinite(Date.parse(changes.receivedDate))) fail('Invalid received date');
        const days = reviewCycleDays(changes.category, config);
        changes.deadline = projectDateKey(calculateDeadline(changes.receivedDate, days, config.holidays || [], undefined, storage.calendar.current(), storage.calendar.note));
      }
    }
    db.exec('SAVEPOINT native_drawing');
    try {
      if (!owner) db.prepare("INSERT INTO drawings(id,project_id,status,current_round) VALUES(?,?,'Pending',?)").run(id, projectId, changes.currentRound || 'A');
      // Write metadata before the transition. Both commit in one SQLite transaction.
      const fields = Object.keys(columns).filter(field => field in changes && field !== 'status' && field !== 'currentRound' && !(statusChanged && field === 'reviewDeadline'));
      if (fields.length) db.prepare(`UPDATE drawings SET ${fields.map(f => columns[f] + '=?').join(',')} WHERE project_id=? AND id=?`).run(...fields.map(f => value(f, changes[f])), projectId, id);
      if (changes.assignees !== undefined) {
        db.prepare('DELETE FROM drawing_assignees WHERE drawing_id=?').run(id);
        for (const a of new Set(changes.assignees.filter((x: any) => x != null).map(String))) db.prepare('INSERT INTO drawing_assignees(drawing_id,reviewer_id) VALUES(?,?)').run(id, a as string);
      }
      // Remarks are written row by row: untouched remarks are never deleted.
      const insertRemark = db.prepare('INSERT INTO drawing_remarks(id,project_id,drawing_id,content,created_at,resolved) VALUES(?,?,?,?,?,?) ON CONFLICT(id) DO UPDATE SET content=excluded.content,resolved=excluded.resolved WHERE drawing_remarks.drawing_id=excluded.drawing_id');
      if (changes.remarks !== undefined) {
        // Full list (import, legacy client): delete only the missing rows, upsert the rest.
        const keep = new Set(changes.remarks.map((r: any) => String(r?.id ?? '')).filter(Boolean));
        for (const row of db.prepare('SELECT id FROM drawing_remarks WHERE drawing_id=?').all(id)) if (!keep.has(String(row.id))) db.prepare('DELETE FROM drawing_remarks WHERE id=? AND drawing_id=?').run(row.id, id);
        for (const r of changes.remarks) insertRemark.run(String(r?.id || randomUUID()), projectId, id, String(r?.content || ''), String(r?.createdAt || new Date().toISOString()), r?.resolved ? 1 : 0);
      }
      if (remarkOps) {
        for (const r of remarkOps.remove) db.prepare('DELETE FROM drawing_remarks WHERE id=? AND drawing_id=?').run(String(r?.id ?? r), id);
        for (const r of remarkOps.update) {
          const sets: string[] = [], args: any[] = [];
          if (r?.content !== undefined) { sets.push('content=?'); args.push(String(r.content ?? '')); }
          if (r?.resolved !== undefined) { sets.push('resolved=?'); args.push(r.resolved ? 1 : 0); }
          if (sets.length) db.prepare(`UPDATE drawing_remarks SET ${sets.join(',')} WHERE id=? AND drawing_id=?`).run(...args, String(r.id), id);
        }
        for (const r of remarkOps.add) db.prepare('INSERT INTO drawing_remarks(id,project_id,drawing_id,content,created_at,resolved) VALUES(?,?,?,?,?,?) ON CONFLICT(id) DO NOTHING').run(String(r?.id || randomUUID()), projectId, id, String(r?.content || ''), String(r?.createdAt || new Date().toISOString()), r?.resolved ? 1 : 0);
      }
      // Do not replace authoritative status history from an old page. Append non-status local entries.
      if (source === 'import' && !hasPcf && changes.statusHistory !== undefined) db.prepare('DELETE FROM drawing_status_history WHERE drawing_id=?').run(id);
      if (changes.statusHistory !== undefined) for (const h of changes.statusHistory) {
        if (String(h.content || '').includes('Status:') && !(source === 'import' && !hasPcf)) continue;
        db.prepare('INSERT INTO drawing_status_history(id,drawing_id,content,created_at) VALUES(?,?,?,?) ON CONFLICT(id) DO NOTHING').run(h.id || randomUUID(), id, h.content || '', h.createdAt || new Date().toISOString());
      }
      if (owner && !hasPcf && (changes.manualCommentsCount !== undefined || changes.manualOpenCommentsCount !== undefined)) {
        const after: any = db.prepare('SELECT manual_comments_count,manual_open_comments_count FROM drawings WHERE id=?').get(id);
        if (owner.manual_comments_count !== after.manual_comments_count || owner.manual_open_comments_count !== after.manual_open_comments_count) writeAudit(db,{table:'drawings',rowId:id,projectId,action:'COMMENTS',detail:{ customId: changes.customId ?? owner.custom_id, drawingNo: changes.drawingNo ?? owner.drawing_no, from: { total: owner.manual_comments_count, open: owner.manual_open_comments_count }, to: { total: after.manual_comments_count, open: after.manual_open_comments_count }, source },createdAt:new Date().toISOString()});
      }
      db.prepare('UPDATE projects SET last_updated=? WHERE id=?').run(new Date().toISOString(), projectId);
      if (changes.status !== undefined) {
        if (source === 'import' && !owner && !hasPcf) db.prepare('UPDATE drawings SET status=? WHERE id=?').run(changes.status,id);
        else transitionDrawingStatus(storage, realtime, projectId, id, changes.status, source, undefined, hooks);
      }
      if (drawingNoChanged || titleChanged) {
        pcfSynced = storage.syncProjectFields(
          projectId,
          id,
          {
            ...(drawingNoChanged ? { planNo: String(changes.drawingNo ?? '') } : {}),
            ...(titleChanged ? { planTitle: String(changes.title ?? '') } : {}),
          },
          pcfActor, undefined, hooks,
        );
      }
      db.exec('RELEASE native_drawing');
    } catch (e) { db.exec('ROLLBACK TO native_drawing; RELEASE native_drawing'); throw e; }
    if (pcfSynced) afterCommit(hooks, () => realtime.changed(projectId + '/' + id, pcfSynced, pcfActor));
    const changedFields = Object.keys(changes).filter(f => f !== 'id' && f !== 'hasPcf');
    if (remarkOps && !changedFields.includes('remarks')) changedFields.push('remarks');
    afterCommit(hooks, () => realtime.projectChanged(projectId, id, input.changes === undefined ? ['project-data'] : changedFields));
    const result: any = readDrawing(db, projectId, id)!;
    result.logs = changes.logs || [];
    const expected = { ...result };
    for (const field of Object.keys(columns)) if (field in changes && field !== 'status' && field !== 'currentRound' && !(statusChanged && field === 'reviewDeadline')) expected[field] = value(field, changes[field]);
    if (changes.assignees !== undefined) expected.assignees = [...new Set(changes.assignees.filter((a: any) => a != null).map(String))];
    if (changes.remarks !== undefined) expected.remarks = changes.remarks;
    return { ...result, __expected: expected };
  }
}
