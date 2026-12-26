import type { DatabaseSync } from 'node:sqlite';
import { randomUUID } from 'node:crypto';
import { drawingConflict, snapshotPcfConflicts, writeDrawingLocked, type SnapshotConflict } from './drawing-write.ts';
import { readDrawing } from './drawing-revision.ts';
import type { PcfStorage } from './pcf-storage.ts';
import type { PcfRealtime } from './pcf-realtime.ts';
import { fail, safeId } from './pcf-model.ts';
import { mergeConfiguration } from './project-config-merge.ts';
import { getProjectConfiguration } from './project-read.ts';
import { setProjectPassword } from './project-password.ts';
import { authorizeProjectPatch } from './project-patch-auth.ts';
import { changedProjectPatch } from './project-patch-changes.ts';
import type { RequestUser } from './identity.ts';
import { afterCommit, coordinatedTransaction, type CommitHooks } from './commit-hooks.ts';
import {saveReceiptKey,replaySave,recordSave} from './project-save-receipts.ts';
import type { NbwShips, LinkFailure, ShipLinkWarning } from './nbw-ships.ts';
import { hasPermission } from './capabilities.ts';
import {auditTracker} from './tracker-auth.ts';
import { assertTrackerRounds } from './round-signoffs.ts';
import {requireProjectAccess,saveProjectRoster,projectRoster,canAccessProject} from './project-membership.ts';

export type RecordValue = Record<string, any>;
export type Verification = { ok: boolean; checked: number; mismatched: { id: string; customId?: string; fields: string[] }[]; error?: string; conflicts?: SnapshotConflict[] };
const skipped = (): Verification => ({ ok: true, checked: 0, mismatched: [] });

function findDuplicateCustomIds(
  db: DatabaseSync,
  projectId: string,
  updates: RecordValue[],
  deleted: string[],
): Array<{ id: string; customId: string; conflictWithId: string }> {
  const normalize = (v: unknown) => String(v ?? '').trim().toLowerCase();
  const deletedSet = new Set(deleted);
  const existingRows = db.prepare('SELECT id, custom_id FROM drawings WHERE project_id=?').all(projectId) as Array<{ id: string; custom_id: string | null }>;
  const prevNormById = new Map<string, string>();
  const finalCustomIds = new Map<string, { raw: string; norm: string }>();
  for (const row of existingRows) {
    const id = String(row.id);
    const raw = String(row.custom_id ?? '').trim();
    const norm = raw.toLowerCase();
    prevNormById.set(id, norm);
    if (!deletedSet.has(id)) finalCustomIds.set(id, { raw, norm });
  }
  const checkedTargets: Array<{ id: string; raw: string; norm: string }> = [];
  for (const drawing of updates) {
    const id = String(drawing.id);
    const changes = drawing.changes && typeof drawing.changes === 'object' && !Array.isArray(drawing.changes) ? drawing.changes : null;
    const hasCustomId = changes ? Object.hasOwn(changes, 'customId') : Object.hasOwn(drawing, 'customId');
    if (!hasCustomId) continue;
    const raw = String((changes ? changes.customId : drawing.customId) ?? '').trim();
    const norm = normalize(raw);
    const isNewOrReintroduced = !prevNormById.has(id) || deletedSet.has(id);
    const changed = isNewOrReintroduced ? norm !== '' : (norm !== '' && norm !== prevNormById.get(id));
    finalCustomIds.set(id, { raw, norm });
    if (changed) checkedTargets.push({ id, raw, norm });
  }
  const duplicates: Array<{ id: string; customId: string; conflictWithId: string }> = [];
  for (const target of checkedTargets) {
    for (const [otherId, entry] of finalCustomIds.entries()) {
      if (otherId !== target.id && entry.norm === target.norm) {
        duplicates.push({ id: target.id, customId: target.raw, conflictWithId: otherId });
        break;
      }
    }
  }
  return duplicates;
}

export function transaction<T>(db: DatabaseSync, name: string, work: () => T): T {
  db.exec('SAVEPOINT ' + name);
  try { const result = work(); db.exec('RELEASE ' + name); return result; }
  catch (error) { db.exec('ROLLBACK TO ' + name + '; RELEASE ' + name); throw error; }
}

// Configuration updates and each child's replacement are synchronous transactions.
// No request can interleave between DELETE and INSERT, regardless of project size.
export function saveConfiguration(db: DatabaseSync, projectId: string, conf: RecordValue, full: boolean): number {
  return transaction(db, 'project_configuration', () => {
    let statements = 0;
    if (Object.hasOwn(conf, 'password')) { setProjectPassword(db,projectId,conf.password); statements++; }
    const settings: RecordValue = {
      displayName: conf.displayName,
      holidays: Array.isArray(conf.holidays) ? JSON.stringify(conf.holidays) : full ? '[]' : undefined,
      roundACycle: conf.roundACycle, otherRoundsCycle: conf.otherRoundsCycle,
      autoSyncInterval: conf.autoSyncInterval,
      projectSummary: conf.projectSummary ? JSON.stringify(conf.projectSummary) : undefined,
      // Legacy projects used the global catalog until they saved an explicit roster.
      // Empty is meaningful: do not silently repopulate a project's removed reviewers.
      legacyReviewers: Array.isArray(conf.reviewers) ? JSON.stringify(conf.reviewers.flatMap((r: any) => r?.id ? [{ id: String(r.id), name: String(r.name || r.id) }] : typeof r === 'string' && r ? [{ id: r, name: r }] : [])) : undefined,
    };
    for (const [key, value] of Object.entries(settings)) if (value !== undefined && value !== null) {
      db.prepare('INSERT INTO project_settings(project_id,setting_key,setting_value) VALUES(?,?,?) ON CONFLICT(project_id,setting_key) DO UPDATE SET setting_value=excluded.setting_value').run(projectId, key, String(value)); statements++;
    }
    if (conf.disciplineDefaults && typeof conf.disciplineDefaults === 'object') {
      db.prepare('DELETE FROM discipline_defaults WHERE project_id=?').run(projectId); statements++;
      for (const [discipline, reviewer] of Object.entries(conf.disciplineDefaults)) if (reviewer) {
        db.prepare('INSERT INTO discipline_defaults(project_id,discipline,reviewer_id) VALUES(?,?,?)').run(projectId, discipline, String(reviewer)); statements++;
      }
    }
    if (conf.defaultAssignees && typeof conf.defaultAssignees === 'object') {
      db.prepare('DELETE FROM discipline_default_assignees WHERE project_id=?').run(projectId); statements++;
      for (const [discipline, reviewers] of Object.entries(conf.defaultAssignees)) if (Array.isArray(reviewers)) for (const reviewer of reviewers) {
        db.prepare('INSERT INTO discipline_default_assignees(project_id,discipline,reviewer_id) VALUES(?,?,?)').run(projectId, discipline, String(reviewer)); statements++;
      }
    }
    if (Array.isArray(conf.reviewers)) for (const reviewer of conf.reviewers) if (reviewer.id) {
      db.prepare('INSERT INTO reviewers(id,display_name) VALUES(?,?) ON CONFLICT(id) DO UPDATE SET display_name=excluded.display_name').run(String(reviewer.id), String(reviewer.name || reviewer.id)); statements++;
    }
    return statements;
  });
}

export function writeTracker(db: DatabaseSync, projectId: string, data: RecordValue, replace: boolean, realtime?: PcfRealtime, hooks?: CommitHooks): number {
  let statements = 0;
  for (const [drawingId, reviewers] of Object.entries(data || {})) {
    if (!reviewers || typeof reviewers !== 'object') continue;
    transaction(db, 'tracker_drawing', () => {
      if (replace) { db.prepare('DELETE FROM review_tracker WHERE project_id=? AND drawing_id=?').run(projectId, drawingId); statements++; }
      for (const [reviewerId, info] of Object.entries(reviewers as RecordValue)) {
        if (!info || typeof info !== 'object') fail('Invalid tracker entry');
        db.prepare('INSERT INTO review_tracker(project_id,drawing_id,raw_drawing_ref,reviewer_id,done,done_at) VALUES(?,?,?,?,?,?) ON CONFLICT(project_id,drawing_id,reviewer_id) DO UPDATE SET done=excluded.done,done_at=excluded.done_at').run(projectId, drawingId, drawingId, reviewerId, booleanValue(info.done) ? 1 : 0, info.doneAt ? String(info.doneAt) : null); statements++;
      }
    });
    afterCommit(hooks, () => realtime?.projectChanged(projectId, drawingId, ['reviewTracker']));
  }
  return statements;
}

function booleanValue(value: unknown): boolean {
  return value === true || (typeof value === 'number' && value !== 0) || (typeof value === 'string' && ['1','true','yes','y'].includes(value.trim().toLowerCase()));
}

// Keep the existing read-after-write contract, including protected PCF columns.
export function verifyProjectWrite(db: DatabaseSync, projectId: string, drawings: RecordValue[], tracker: RecordValue | null): Verification {
  if (!drawings.length && !Object.keys(tracker || {}).length) return skipped();
  try {
    const rows = new Map(db.prepare('SELECT * FROM drawings WHERE project_id=?').all(projectId).map(row => [String(row.id), row]));
    const pcfIds = new Set(db.prepare('SELECT drawing_id FROM pcf_index WHERE project_id=?').all(projectId).map(row => String(row.drawing_id)));
    const counts = (table: string) => new Map(db.prepare(`SELECT drawing_id,COUNT(*) AS n FROM ${table} WHERE drawing_id IN (SELECT id FROM drawings WHERE project_id=?) GROUP BY drawing_id`).all(projectId).map(row => [String(row.drawing_id), Number(row.n)]));
    const assignees = counts('drawing_assignees'), remarks = counts('drawing_remarks'), history = counts('drawing_status_history');
    const mismatches = new Map<string, { id: string; customId?: string; fields: string[] }>();
    const add = (id: string, fields: string[], customId?: string) => { if (!fields.length) return; const entry = mismatches.get(id); if (entry) entry.fields.push(...fields); else mismatches.set(id, { id, customId: customId || undefined, fields }); };
    const columns: Record<string, string> = { customId:'custom_id',drawingNo:'drawing_no',discipline:'discipline',title:'title',status:'status',version:'version',currentRound:'current_round',reviewDeadline:'review_deadline',manualCommentsCount:'manual_comments_count',manualOpenCommentsCount:'manual_open_comments_count',checked:'checked',checkedSynced:'checked_synced',receivedDate:'received_date',category:'category',deadline:'deadline' };
    for (const drawing of drawings) {
      const id = String(drawing.id), expected = drawing.__expected || drawing, actual = rows.get(id);
      const fields: string[] = [];
      if (!actual) fields.push('missing');
      else for (const [field, column] of Object.entries(columns)) {
        if (pcfIds.has(id) && ['version','currentRound','manualCommentsCount','manualOpenCommentsCount'].includes(field)) continue;
        if (expected[field] !== actual[column]) fields.push(field);
      }
      if ((assignees.get(id) || 0) !== new Set((expected.assignees || []).filter((a: unknown) => a != null).map(String)).size) fields.push('assigneeCount');
      if ((remarks.get(id) || 0) !== (expected.remarks || []).length) fields.push('remarkCount');
      if ((history.get(id) || 0) !== (drawing.statusHistory || []).length) fields.push('statusHistoryCount');
      add(id, fields, expected.customId);
    }
    const actualTracker = new Map(db.prepare('SELECT drawing_id,reviewer_id,done FROM review_tracker WHERE project_id=?').all(projectId).map(row => [JSON.stringify([row.drawing_id,row.reviewer_id]), Number(row.done)]));
    for (const [id, reviewers] of Object.entries(tracker || {})) {
      if (!reviewers || typeof reviewers !== 'object') continue;
      const fields: string[] = [];
      for (const [reviewer, info] of Object.entries(reviewers as RecordValue)) if ((actualTracker.get(JSON.stringify([id,reviewer])) || 0) !== (booleanValue(info?.done) ? 1 : 0)) fields.push('tracker:' + reviewer);
      add(id, fields);
    }
    return { ok: !mismatches.size, checked: drawings.length + Object.keys(tracker || {}).length, mismatched: [...mismatches.values()] };
  } catch (error) { return { ok: false, checked: 0, mismatched: [], error: error instanceof Error ? error.message : 'Verification query failed' }; }
}

export class ProjectWriter {
  constructor(readonly storage: PcfStorage, readonly realtime: PcfRealtime, private readonly ships?: NbwShips) {}
  private configuration(projectId: string, conf: RecordValue, full: boolean, hooks?: CommitHooks): void {
    saveConfiguration(this.storage.db,projectId,conf,full);
    afterCommit(hooks, () => this.realtime.projectConfigChanged(projectId));
  }
  // Caller holds storage.serial(projectId, id).
  private removeLocked(projectId: string, id: string, hooks?: CommitHooks): void {
    transaction(this.storage.db, 'delete_drawing', () => {
      // Scope every child deletion by ownership, including legacy tracker rows.
      if (!this.storage.db.prepare('SELECT 1 FROM drawings WHERE project_id=? AND id=?').get(projectId,id)) return;
      for (const table of ['drawing_assignees','drawing_status_history','drawing_remarks']) this.storage.db.prepare('DELETE FROM ' + table + ' WHERE drawing_id=?').run(id);
      this.storage.db.prepare('DELETE FROM review_tracker WHERE project_id=? AND drawing_id=?').run(projectId,id);
      this.storage.db.prepare('DELETE FROM drawings WHERE project_id=? AND id=?').run(projectId,id);
    });
    afterCommit(hooks, () => this.realtime.projectChanged(projectId,id,['project-data']));
  }
  /** Whole-project replacement. Import-only: used by the SQL/JSON importer and the admin JSON import.
   *  It does not check revisions, so it must not be exposed to the app again; app saves go through patch(). */
  async save(projectId: string, project: RecordValue, tracker: RecordValue, source = 'import'): Promise<Verification> {
    if (!project || !Array.isArray(project.drawings)) return skipped();
    safeId(projectId);
    const normalized = {...project,drawings:project.drawings.map(drawing=>({...drawing,id:safeId(drawing?.id || randomUUID())}))};
    return this.storage.serialMany(projectId, this.replacementDrawingIds(projectId, normalized), () =>
      coordinatedTransaction(this.storage.db, 'project_replace', hooks => this.saveLocked(projectId, normalized, tracker, source, hooks)));
  }

  private replacementDrawingIds(projectId: string, project: RecordValue): string[] {
    const ids = project.drawings.map((drawing: RecordValue) => safeId(drawing?.id));
    return [...ids, ...this.storage.db.prepare('SELECT id FROM drawings WHERE project_id=?').all(projectId).map(row => String(row.id))];
  }

  private trackerDiffers(db: DatabaseSync, projectId: string, drawingId: string, incoming: unknown): boolean {
    const normalize = (entries: Record<string, any>) => JSON.stringify(
      Object.entries(entries)
        .map(([reviewer, info]) => [String(reviewer), booleanValue(info?.done) ? 1 : 0, info?.doneAt ? String(info.doneAt) : null] as const)
        .filter(([, done, doneAt]) => done !== 0 || doneAt !== null)
        .sort((a, b) => (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0)),
    );
    const live: Record<string, { done: number; doneAt: string | null }> = {};
    for (const row of db.prepare('SELECT reviewer_id,done,done_at FROM review_tracker WHERE project_id=? AND drawing_id=? AND IFNULL(_deleted,0)!=1').all(projectId, drawingId)) {
      live[String(row.reviewer_id)] = { done: Number(row.done), doneAt: row.done_at == null ? null : String(row.done_at) };
    }
    if (incoming === undefined || incoming === null) return normalize({}) !== normalize(live);
    if (typeof incoming !== 'object' || Array.isArray(incoming)) return false;
    return normalize(incoming as Record<string, any>) !== normalize(live);
  }

  private missingLivePcfDrawings(db: DatabaseSync, projectId: string, incomingIds: ReadonlySet<string>) {
    const missing: Array<{ projectId: string; id: string; customId?: string; fields: string[] }> = [];
    for (const row of db.prepare(`SELECT p.drawing_id,d.custom_id FROM pcf_index p JOIN drawings d ON d.project_id=p.project_id AND d.id=p.drawing_id WHERE p.project_id=? AND IFNULL(d._deleted,0)!=1`).all(projectId)) {
      const id = String(row.drawing_id);
      if (incomingIds.has(id)) continue;
      missing.push({ projectId, id, customId: row.custom_id ? String(row.custom_id) : undefined, fields: ['missingFromSnapshot'] });
    }
    return missing;
  }

  // Admin preflight: reject stale PCF snapshots or missing live PCF drawings before any write instead of
  // forcing old-round workflow fields onto the authoritative PCF round or orphaning pcf_index rows.
  preflightImport(entries: unknown[]): Array<{ projectId: string; id: string; customId?: string; fields: string[] }> {
    const db = this.storage.db, conflicts: Array<{ projectId: string; id: string; customId?: string; fields: string[] }> = [];
    for (const entry of entries as any[]) {
      const project = entry?.project, tracker = entry?.reviewTracker;
      if (!project || typeof project.id !== 'string' || !Array.isArray(project.drawings)) continue;
      let projectId: string;
      try { projectId = safeId(project.id); } catch { continue; }
      const incomingIds = new Set<string>();
      for (const drawing of project.drawings) {
        if (!drawing || typeof drawing !== 'object' || typeof drawing.id !== 'string') continue;
        let id: string;
        try { id = safeId(drawing.id); } catch { continue; }
        incomingIds.add(id);
        try {
          const fields = snapshotPcfConflicts(db, projectId, drawing);
          const hasPcf = !!db.prepare('SELECT 1 FROM pcf_index WHERE project_id=? AND drawing_id=?').get(projectId, id);
          const incoming = tracker && typeof tracker === 'object' ? tracker[drawing.id] : null;
          if (hasPcf && this.trackerDiffers(db, projectId, id, incoming) && !fields.includes('reviewTracker')) fields.push('reviewTracker');
          if (!fields.length) continue;
          conflicts.push({ projectId, id, customId: typeof drawing.customId === 'string' ? drawing.customId : undefined, fields });
        } catch { continue; }
      }
      conflicts.push(...this.missingLivePcfDrawings(db, projectId, incomingIds));
    }
    return conflicts;
  }

  // Online restore is an all-or-nothing batch, unlike replaying individual
  // project replaces. A bad row in any project must not affect the live data.
  async importProjects(entries: unknown[], onSuccess: (imported: number) => void, rejectPcfConflicts = false): Promise<number> {
    const db = this.storage.db, ids = new Set<string>(), projectIds = new Set<string>();
    const projects = entries.map((value: any) => {
      const p = value?.project, tracker = value?.reviewTracker ?? {};
      if (!p || !Array.isArray(p.drawings) || !tracker || typeof tracker !== 'object' || Array.isArray(tracker)) fail('Invalid project entry in import');
      const projectId = safeId(p.id);
      if (projectIds.has(projectId)) fail('Duplicate project in import: ' + projectId);
      projectIds.add(projectId);
      for (const drawing of p.drawings) {
        const id = safeId(drawing?.id);
        if (ids.has(id)) fail('Duplicate drawing in import: ' + id);
        ids.add(id);
      }
      return { projectId, project: p, tracker };
    }).sort((a,b) => a.projectId.localeCompare(b.projectId));
    const run = (i: number): Promise<number> | number => {
      if (i < projects.length) {
        const {projectId,project} = projects[i];
        return this.storage.serialMany(projectId, this.replacementDrawingIds(projectId,project), () => run(i + 1));
      }
      return coordinatedTransaction(db,'admin_project_import',hooks => {
        for (const {projectId,project} of projects) for (const drawing of project.drawings) {
          const owner = db.prepare('SELECT project_id FROM drawings WHERE id=?').get(drawing.id);
          if (owner && owner.project_id !== projectId) fail('An imported drawing belongs to another project',409);
        }
        for (const {projectId,project,tracker} of projects) {
          const result = this.saveLocked(projectId,project,tracker,'import',hooks,rejectPcfConflicts);
          if (!result.ok) fail('Project import verification failed for ' + projectId,409);
          if (rejectPcfConflicts && result.conflicts?.length) {
            throw Object.assign(new Error('Import conflicts with PCF-managed fields; nothing was imported'), {
              status: 409, body: { code: 'IMPORT_CONFLICT', conflicts: result.conflicts.map(conflict => ({ projectId, ...conflict })) },
            });
          }
        }
        onSuccess(projects.length);
        return projects.length;
      });
    };
    return run(0);
  }

  private saveLocked(projectId: string, project: RecordValue, tracker: RecordValue, source: string, hooks: CommitHooks, rejectPcfConflicts = false): Verification {
    const db = this.storage.db;
    const valid = new Set<string>(project.drawings.map((d: RecordValue) => String(d.id)));
    const conflicts: SnapshotConflict[] = [];
    if (rejectPcfConflicts) {
      for (const missing of this.missingLivePcfDrawings(db, projectId, valid)) {
        conflicts.push({ id: missing.id, customId: missing.customId, fields: missing.fields });
      }
      if (conflicts.length) return { ok: true, checked: 0, mismatched: [], conflicts };
    }
    db.prepare("INSERT INTO projects(id,name,storage_path,last_updated) VALUES(?,?,?,datetime('now')) ON CONFLICT(id) DO UPDATE SET name=excluded.name,storage_path=excluded.storage_path,last_updated=excluded.last_updated").run(projectId,String(project.name || projectId),String(project.storagePath || ''));
    for (const row of db.prepare('SELECT id FROM drawings WHERE project_id=?').all(projectId)) if (!valid.has(String(row.id))) this.removeLocked(projectId,String(row.id),hooks);
    if (project.conf) this.configuration(projectId,project.conf,true,hooks);
    const written: RecordValue[] = [];
    for (const drawing of project.drawings) {
      const result = writeDrawingLocked(this.storage,this.realtime,projectId,{...drawing,id:safeId(drawing.id || randomUUID())},source,hooks);
      written.push(result);
      if (Array.isArray(result.__conflicts) && result.__conflicts.length) conflicts.push({ id: String(result.id), customId: result.customId || undefined, fields: result.__conflicts });
    }
    const conflictById = new Map(conflicts.map(conflict => [conflict.id, conflict]));
    const sanitized: RecordValue = {};
    for (const drawing of project.drawings) {
      const id = String(drawing.id);
      const hasPcf = !!db.prepare('SELECT 1 FROM pcf_index WHERE project_id=? AND drawing_id=?').get(projectId, id);
      const incoming = tracker?.[id];
      const trackerChanged = hasPcf && this.trackerDiffers(db, projectId, id, incoming);
      // A stale PCF snapshot (or differing PCF tracker/APR) must not replace the live round's tracker/APR.
      if (conflictById.has(id) || trackerChanged) {
        if (trackerChanged) {
          const conflict: SnapshotConflict = conflictById.get(id) || { id, customId: typeof drawing.customId === 'string' ? drawing.customId : undefined, fields: [] };
          if (!conflict.fields.includes('reviewTracker')) conflict.fields.push('reviewTracker');
          if (!conflictById.has(id)) { conflicts.push(conflict); conflictById.set(id, conflict); }
        }
        continue;
      }
      if (!incoming || typeof incoming !== 'object') continue;
      const allowed = new Set([...(drawing.assignees || []).map(String),'__approved__']);
      const entry = Object.fromEntries(Object.entries(incoming).filter(([reviewer]) => allowed.has(reviewer)));
      if (Object.keys(entry).length) sanitized[id] = entry;
    }
    db.prepare('DELETE FROM review_tracker WHERE project_id=? AND drawing_id NOT IN (SELECT id FROM drawings WHERE project_id=?)').run(projectId,projectId);
    const fullTracker = Object.fromEntries(project.drawings.filter((d: RecordValue) => d.id && !conflictById.has(String(d.id))).map((d: RecordValue) => [d.id,sanitized[d.id] || {}]));
    writeTracker(db,projectId,fullTracker,true,this.realtime,hooks);
    const verification = verifyProjectWrite(db,projectId,written,sanitized);
    if (!verification.ok) fail('Project import verification failed for ' + projectId + ': ' + verification.mismatched.map(m => m.id + '[' + m.fields.join(',') + ']').join('; '), 409);
    return conflicts.length ? { ...verification, conflicts } : verification;
  }
  async patch(projectId: string, body: RecordValue, user?: RequestUser) {
    safeId(projectId);
    const db = this.storage.db;
    if (body.updatedDrawings !== undefined && !Array.isArray(body.updatedDrawings)) fail('Invalid updatedDrawings');
    if (body.deletedDrawingIds !== undefined && !Array.isArray(body.deletedDrawingIds)) fail('Invalid deletedDrawingIds');
    const deleted: string[] = [...new Set<string>((body.deletedDrawingIds || []).map((id: unknown) => safeId(id)))];
    const deleteRevs = body.deletedDrawingRevisions || {};
    if (typeof deleteRevs !== 'object' || Array.isArray(deleteRevs) || Object.entries(deleteRevs).some(([id,rev]) => !deleted.includes(id) || typeof rev !== 'string')) fail('Invalid deletedDrawingRevisions');
    let updates: RecordValue[] = (body.updatedDrawings || []).map((drawing: RecordValue) => {
      if (!drawing || typeof drawing !== 'object' || Array.isArray(drawing)) fail('Invalid drawing');
      return { ...drawing, id: safeId(drawing.id ? String(drawing.id) : randomUUID()) };
    });
    if (updates.some(d => deleted.includes(d.id))) fail('A drawing cannot be updated and deleted in the same save');
    // New ship links whose search result expired (or a restarted hub) are re-checked upstream
    // here, outside the transaction; only editors of this project trigger the lookup.
    let linkFailures: Map<string, LinkFailure> | undefined;
    const incomingSummary = body.conf && typeof body.conf === 'object' ? body.conf.projectSummary : undefined;
    if (user && this.ships && incomingSummary && hasPermission(user, 'project.settings') && canAccessProject(db, projectId, user))
      linkFailures = await this.ships.prepareLinks(projectId, user.id, incomingSummary);
    // Lock every touched drawing, then check revisions and write everything in
    // one SQLite transaction: a conflict on any drawing rolls back the batch.
    return this.storage.serialMany(projectId, [...deleted, ...updates.map(d => String(d.id))], () => coordinatedTransaction(db, 'project_patch', hooks => {
      const receipt=user?saveReceiptKey(body):undefined;
      const creating=!db.prepare('SELECT 1 FROM projects WHERE id=?').get(projectId);
      if (user) {
        if(!creating) requireProjectAccess(db,projectId,user);
        if(receipt){const replay=replaySave(db,projectId,user.id,receipt);if(replay){if(replay.verification && !replay.verification.ok)replay.verification=verifyProjectWrite(db,projectId,replay.drawings || [],body.reviewTracker || null);return replay;}}
        body = changedProjectPatch(db,projectId,{...body,updatedDrawings:updates});
        updates = body.updatedDrawings || [];
        authorizeProjectPatch(db,projectId,body,user);
      }
      db.prepare('INSERT INTO projects(id,name,last_updated) VALUES(?,?,?) ON CONFLICT(id) DO NOTHING').run(projectId,String(body.projectName || projectId),new Date().toISOString());
      const conflicts = updates.map(drawing => drawingConflict(db,projectId,drawing)).filter(Boolean);
      // A stale deletion is never retried against a newer version without the
      // user seeing and confirming that version. Already-absent is idempotent.
      const deleteConflicts = deleted.flatMap(id => {
        const current = readDrawing(db,projectId,id);
        return current && (!Object.hasOwn(deleteRevs,id) || deleteRevs[id] !== current.rev)
          ? [{ id, customId: current.customId, fields:['deleted'], current }] : [];
      });
      if (deleteConflicts.length) throw Object.assign(new Error('Review the latest drawing and confirm the deletion again'), {
        status:409, body:{code:'DELETE_CONFLICT',conflicts:deleteConflicts},
      });
      // Settings travel key by key with the values they had when editing started (confBase).
      const config = body.conf && typeof body.conf === 'object' ? mergeConfiguration(db,projectId,body.conf,body.confBase,!!user) : null;
      const confConflicts = config?.conflicts || [];
      if (conflicts.length) throw Object.assign(new Error('Drawing changed on the server since it was loaded'), { status: 409, body: { code: 'DRAWING_CONFLICT', conflicts, confConflicts } });
      if (confConflicts.length) throw Object.assign(new Error('Project settings changed on the server since they were loaded'), { status: 409, body: { code: 'CONFIG_CONFLICT', conflicts: [], confConflicts } });
      const duplicateCustomIds = findDuplicateCustomIds(db, projectId, updates, deleted);
      if (duplicateCustomIds.length) {
        throw Object.assign(
          new Error(`Duplicate drawing ID: ${duplicateCustomIds.map(d => d.customId).join(', ')}`),
          { status: 409, body: { code: 'DUPLICATE_CUSTOM_ID', duplicates: duplicateCustomIds } },
        );
      }
      // Sign-offs that travel with a PATCH are bound to the round the page loaded, exactly like the
      // round-scoped tracker PUT: a stale round rejects the whole batch before anything is written.
      if (body.trackerRounds !== undefined) {
        const tracker = body.reviewTracker && typeof body.reviewTracker === 'object' && !Array.isArray(body.reviewTracker) ? body.reviewTracker : {};
        const rounds = body.trackerRounds;
        if (!rounds || typeof rounds !== 'object' || Array.isArray(rounds)) fail('Invalid expected review rounds');
        assertTrackerRounds(db, projectId, Object.fromEntries(Object.entries(tracker).filter(([id]) => Object.hasOwn(rounds, id))), rounds);
      }
      for (const id of deleted) this.removeLocked(projectId,id,hooks);
      // Legacy delta response counted only the final tracker/timestamp group:
      // configuration/deletions were drained before native drawing writes.
      let statements = 0;
      let shipLinkWarnings: ShipLinkWarning[] = [];
      if (config) {
        if (this.storage.calendar && !creating && Object.hasOwn(config.conf, 'holidays')) fail('Company holidays are managed in NB Workbench', 422);
        if (Object.hasOwn(config.conf, 'projectSummary')) {
          const summary = config.conf.projectSummary;
          if (user && this.ships) {
            if (!summary || !Array.isArray(summary.ships)) fail('Invalid project summary');
            shipLinkWarnings = this.ships.checkChanges(projectId, user.id, summary, Object.hasOwn(body.confBase || {}, 'projectSummary'), linkFailures);
          } else if (Array.isArray(summary?.ships) && summary.ships.some((s: any) => s?.nbwShipId)) {
            // Disabled deployments may retain links, but never manufacture new ones.
            const saved = getProjectConfiguration(db, projectId).projectSummary;
            const ids = new Set((saved?.ships || []).map((s: any) => s?.nbwShipId));
            if (summary.ships.some((s: any) => s?.nbwShipId && !ids.has(s.nbwShipId))) fail('Ship linking is not enabled', 422);
          }
        }
        this.configuration(projectId,config.conf,false,hooks);
      }
      if(user && (creating || config && Object.hasOwn(config.conf,'reviewers'))) {
        const roster = config?.conf.reviewers || [];
        saveProjectRoster(db,projectId,creating ? [...roster.filter((person:any)=>person.id!==user.id),{id:user.id,name:user.name}] : roster);
      }
      if(user) afterCommit(hooks, () => this.realtime.recheckProject(projectId));
      const writeAll = () => updates.map(drawing => writeDrawingLocked(this.storage,this.realtime,projectId,drawing,'app',hooks));
      const collected = this.storage.calendar ? this.storage.calendar.collect(writeAll) : { result: writeAll(), warning: null };
      const written: RecordValue[] = collected.result;
      if (body.reviewTracker && typeof body.reviewTracker === 'object') { statements += writeTracker(db,projectId,body.reviewTracker,!user,this.realtime,hooks); if(user)auditTracker(db,projectId,body.reviewTracker,user); }
      db.prepare("UPDATE projects SET last_updated=datetime('now') WHERE id=?").run(projectId); statements++;
      const result = { success: true, mode: 'delta', statements, verification: verifyProjectWrite(db,projectId,written,body.reviewTracker || null), drawings: written.map(({ __expected, ...drawing }) => drawing), ...(config || user && creating ? { conf: user ? {...getProjectConfiguration(db,projectId),reviewers:projectRoster(db,projectId),passwordSet:false} : getProjectConfiguration(db,projectId) } : {}), ...(collected.warning ? { calendarWarning: collected.warning } : {}), ...(shipLinkWarnings.length ? { shipLinkWarnings } : {}) };
      if(user && receipt)recordSave(db,projectId,user.id,receipt,result);
      return result;
    }));
  }
}
