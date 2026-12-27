import { writeAudit } from './audit.ts';
import { afterCommit, type CommitHooks } from './commit-hooks.ts';
import { readFileSync, readdirSync, statSync, unlinkSync, existsSync, linkSync, renameSync } from 'node:fs';
import { randomUUID, createHash } from 'node:crypto';
import path from 'node:path';
import type { DatabaseSync } from 'node:sqlite';
import type { NbwCalendar } from './nbw-calendar.ts';
import { currentTemplate } from './pcf-template.ts';
import { parseHTML, replaceData } from './pcf-html.ts';
import { atomicWrite } from './atomic-write.ts';
export { parseHTML, replaceData, scriptJSON } from './pcf-html.ts';
export { atomicWrite } from './atomic-write.ts';
import { historyEntries, prepareHistory } from './pcf-history.ts';
import { PcfImageStore, mayHaveInlineImages } from './pcf-images.ts';
import * as modelV26 from './pcf-v26.ts';
import { validateJSON } from './pcf-schema.ts';
import { initData, reconcile, roundNumber, roundLabel, registerFields, fail, type PcfData, type Actor, type RequestActor, type Op, type ApplyOptions, applyOps } from './pcf-model.ts';
import { clearRoundSignoffs, hasActiveSignoff } from './round-signoffs.ts';

function fileSignature(file: string) {
  const s = statSync(file, { bigint: true });
  return [s.mtimeNs, s.ctimeNs, s.size].join(':');
}

export class PcfStorage {
  private queues = new Map<string, Promise<unknown>>();
  private indexVerified = new Map<string, { sig: string; rev: number; filePath: string }>();
  readonly images: PcfImageStore;
  constructor(readonly db: DatabaseSync, readonly dataDir: string, private readonly now: () => number = Date.now, readonly calendar?: NbwCalendar) { this.images = new PcfImageStore(dataDir); }
  file(p: string, d: string) { return path.join(this.dataDir, 'pcf', p, d + '.json'); }
  storedFile(p: string, d: string) {
    const json = this.file(p, d), html = json.replace(/\.json$/, '.html');
    return !existsSync(json) && existsSync(html) ? html : json;
  }
  private storedData(file: string, text: string): PcfData { return file.endsWith('.html') ? parseHTML(text) : JSON.parse(text); }
  historyDir(p: string, d: string) { return path.join(this.dataDir, 'pcf', p, '.history', d); }
  async serial<T>(p: string, d: string, task: () => T | Promise<T>): Promise<T> {
    const key = p + '/' + d, previous = this.queues.get(key) || Promise.resolve();
    const next = previous.catch(() => {}).then(task); this.queues.set(key, next);
    try { return await next; } finally { if (this.queues.get(key) === next) this.queues.delete(key); }
  }
  // Holds the per-drawing locks of every id (sorted, so two batches cannot deadlock) while task runs.
  async serialMany<T>(p: string, ids: string[], task: () => T | Promise<T>): Promise<T> {
    const keys = [...new Set(ids)].sort();
    const run = (i: number): Promise<T> => i >= keys.length ? Promise.resolve().then(task) : this.serial(p, keys[i], () => run(i + 1));
    return run(0);
  }
  private drawing(p: string, d: string) {
    const row = this.db.prepare('SELECT d.*, p.name AS project_name FROM drawings d JOIN projects p ON p.id=d.project_id WHERE d.project_id=? AND d.id=? AND COALESCE(d._deleted,0)=0').get(p, d);
    if (!row) fail('Drawing not found', 404); return row;
  }
  meta(p: string, d: string) { this.load(p, d); return this.db.prepare('SELECT * FROM pcf_index WHERE project_id=? AND drawing_id=?').get(p, d)!; }
  index(p: string) {
    // Also repair a crash between file rename and SQLite commit on project listing.
    const dir = path.join(this.dataDir, 'pcf', p);
    if (existsSync(dir)) {
      const activeIds = new Set(
        (this.db.prepare('SELECT id FROM drawings WHERE project_id=? AND COALESCE(_deleted,0)=0').all(p) as Array<{ id: string }>).map(row => String(row.id)),
      );
      const metaById = new Map(
        (this.db.prepare('SELECT drawing_id,rev,file_path FROM pcf_index WHERE project_id=?').all(p) as Array<{ drawing_id: string; rev: number; file_path: string }>)
          .map(row => [String(row.drawing_id), row]),
      );
      const seen = new Set<string>();
      for (const name of readdirSync(dir)) {
        if (!/^[A-Za-z0-9_-]+\.(json|html)$/.test(name)) continue;
        const id = name.slice(0, -5);
        if (seen.has(id) || !activeIds.has(id)) continue;
        seen.add(id);
        const target = this.storedFile(p, id);
        if (!existsSync(target)) continue;
        const sig = fileSignature(target);
        const relative = path.relative(this.dataDir, target).split(path.sep).join('/');
        const cached = this.indexVerified.get(p + '/' + id);
        const meta = metaById.get(id);
        if (!cached || !meta || cached.sig !== sig || Number(meta.rev) !== cached.rev || meta.file_path !== relative || cached.filePath !== relative) {
          this.load(p, id);
        }
      }
    }
    return this.db.prepare("SELECT * FROM pcf_index WHERE project_id=? ORDER BY drawing_id").all(p);
  }
  load(p: string, d: string) {
    this.drawing(p, d); const file = this.storedFile(p, d);
    if (!existsSync(file)) fail('PCF not found', 404);
    const sig = fileSignature(file);
    const text = readFileSync(file, 'utf8'), data = this.storedData(file, text), rev = Number(data.hub?.rev);
    if (!Number.isSafeInteger(rev) || rev < 1) fail('Invalid stored PCF revision', 500);
    // Legacy inline images (before hub:migrate-pcf-images) are served as references; the next save persists them.
    if (mayHaveInlineImages(text)) this.images.externalize(p, data);
    const meta = this.db.prepare('SELECT rev,file_path FROM pcf_index WHERE project_id=? AND drawing_id=?').get(p, d);
    const relative = path.relative(this.dataDir, file).split(path.sep).join('/');
    if (meta?.rev !== rev || meta?.file_path !== relative) {
      if (meta && Number(meta.rev) > rev) fail('PCF file/index revision mismatch; restore backup', 500);
      this.transaction(() => this.indexWrite(p, d, data));
    }
    this.indexVerified.set(p + '/' + d, { sig, rev, filePath: relative });
    return { data, rev };
  }
  /** load() with every image reference re-inlined as a data URL, for self-contained offline copies. */
  loadHydrated(p: string, d: string) { const { data, rev } = this.load(p, d); return { data: this.images.hydrate(p, data), rev }; }
  create(p: string, d: string, actor: Actor) {
    if (existsSync(this.storedFile(p, d))) return this.meta(p, d);
    const drawing = this.drawing(p, d), html = currentTemplate();
    const data = parseHTML(html), n = roundNumber(drawing.current_round);
    Object.assign(data, { documentId: randomUUID(), comments: [], deleted: [], circulation: [], approvalHistory: [], roundRegister: [], hub: { rev: 0, entities: {} } });
    data.project = { name: drawing.project_name, planNo: drawing.drawing_no, planTitle: drawing.title, revision: drawing.version || '', folder: '', currentRound: n, approval: drawing.status === 'Approved' ? 'Approved' : drawing.status === 'Pending' ? 'Not submitted' : 'Under review' };
    delete data.approvalControl; initData(data);
    this.save(p, d, data, actor, [{ type: 'document.create' }]); return this.meta(p, d);
  }
  private transaction(task: () => void) {
    this.db.exec('SAVEPOINT pcf_write');
    try { task(); this.db.exec('RELEASE pcf_write'); } catch (e) { this.db.exec('ROLLBACK TO pcf_write; RELEASE pcf_write'); throw e; }
  }
  private indexWrite(p: string, d: string, data: PcfData) {
    const before = this.drawing(p, d), open = data.comments.filter((c: any) => c.status === 'open').length, total = data.comments.length;
    const n = data.project.currentRound, row = data.roundRegister.find((r: any) => r.round === n), change = data.hub.lastChange;
    const rounds = data.roundRegister.map((r: any) => Object.fromEntries(['id', 'round', ...registerFields].map(k => [k, r[k] ?? ''])));
    this.db.prepare('INSERT INTO pcf_index (project_id,drawing_id,document_id,rev,file_path,total_comments,open_comments,current_round,approval,rounds_json,updated_at,updated_by_client,updated_by_name) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?) ON CONFLICT(project_id,drawing_id) DO UPDATE SET document_id=excluded.document_id,rev=excluded.rev,file_path=excluded.file_path,total_comments=excluded.total_comments,open_comments=excluded.open_comments,current_round=excluded.current_round,approval=excluded.approval,rounds_json=excluded.rounds_json,updated_at=excluded.updated_at,updated_by_client=excluded.updated_by_client,updated_by_name=excluded.updated_by_name')
      .run(p, d, data.documentId, data.hub.rev, path.relative(this.dataDir, this.storedFile(p, d)).split(path.sep).join('/'), total, open, n, String(data.project.approval), JSON.stringify(rounds), data.updatedAt, change.clientId, change.clientName);
    this.db.prepare('UPDATE drawings SET manual_comments_count=?,manual_open_comments_count=?,current_round=?,version=? WHERE project_id=? AND id=?').run(total, open, roundLabel(n), row?.revision || before.version || '', p, d);
    // A round change (direct PCF edit, round.add or history restore) must not inherit the old round's sign-offs (including APR).
    const roundChanged = String(before.current_round || 'A') !== roundLabel(n);
    const clearedSignoffs = roundChanged ? clearRoundSignoffs(this.db, p, d) : undefined;
    this.db.prepare('UPDATE projects SET last_updated=? WHERE id=?').run(data.updatedAt, p);
    const inserted = this.db.prepare('INSERT OR IGNORE INTO pcf_changes(project_id,drawing_id,rev,client_id,client_name,ip,ops_json,created_at) VALUES(?,?,?,?,?,?,?,?)').run(p, d, data.hub.rev, change.clientId, change.clientName, change.ip, JSON.stringify(change.ops), data.updatedAt);
    if (inserted.changes) writeAudit(this.db,{table:'drawings',rowId:d,projectId:p,action:'COMMENTS',detail:{ customId: before.custom_id, drawingNo: before.drawing_no, from: { total: before.manual_comments_count, open: before.manual_open_comments_count }, to: { total, open }, source: 'PCF', rev: data.hub.rev, round: { from: before.current_round, to: roundLabel(n) }, version: row?.revision || before.version, ...(clearedSignoffs && hasActiveSignoff(clearedSignoffs) ? { clearedSignoffs } : {}) },createdAt:data.updatedAt,opTypes:change.ops.map((op:any)=>op.type)});
  }
  private save(p: string, d: string, data: PcfData, actor: Actor, ops: unknown[], commit?: () => void, hooks?: CommitHooks) {
    // During migration fallback preserve the authoritative HTML, including its
    // template. Use the same revisions/transaction/history as normal JSON saves.
    const file = this.storedFile(p, d), old = existsSync(file) ? readFileSync(file, 'utf8') : null;
    const oldData = old ? this.storedData(file, old) : null, oldRev = oldData?.hub.rev || 0;
    // Images are stored once by content hash; the PCF JSON and its history keep references only.
    this.images.externalize(p, data, { verify: true }); this.images.externalize(p, ops);
    if (oldData && old && mayHaveInlineImages(old)) this.images.externalize(p, oldData);
    const snapshot = oldData ? JSON.stringify(oldData) : null;
    const at = this.now();
    reconcile(data); data.hub.rev = oldRev + 1; data.updatedAt = new Date(at).toISOString();
    data.hub.lastChange = { ...actor, ops }; const next = file.endsWith('.html') ? replaceData(old!, data) : JSON.stringify(data);
    const history = old ? prepareHistory(this.historyDir(p, d), oldRev, snapshot!, actor.clientId, at, atomicWrite) : undefined;
    // Synchronous section: Worker cannot interleave in an open SQLite transaction.
    let renamed = false;
    let preimage: string | undefined;
    const restore = () => {
      this.indexVerified.delete(p + '/' + d);
      try {
        if (preimage) {
          if (renamed) renameSync(preimage, file);
          else unlinkSync(preimage);
        } else if (renamed) {
          if (old !== null) atomicWrite(file, old); else unlinkSync(file);
        }
      } finally { history?.rollback(); }
    };
    try {
      // Reserve the preimage before touching the live file. If a later write
      // fails for lack of space, rollback is a rename, not another data write.
      if (hooks && old !== null) {
        const backup = file + '.rollback-' + randomUUID();
        try { linkSync(file, backup); } catch { atomicWrite(backup, old); }
        preimage = backup;
      }
      this.transaction(() => { this.indexWrite(p, d, data); commit?.(); atomicWrite(file, next); renamed = true; });
    } catch (e) { restore(); throw e; }
    hooks?.onRollback(restore);
    // Finalization must wait for the outer transaction; otherwise retaining a
    // failed revision or pruning recoverable snapshots would escape rollback.
    afterCommit(hooks, () => {
      if (preimage) try { unlinkSync(preimage); } catch (error) { console.warn('PCF rollback file cleanup deferred', error); }
      try { history?.commit(data.hub.rev); } catch (error) { console.warn('PCF history retention deferred', error); }
      const relative = path.relative(this.dataDir, file).split(path.sep).join('/');
      this.indexVerified.set(p + '/' + d, { sig: fileSignature(file), rev: data.hub.rev, filePath: relative });
    });
    return data.hub.rev;
  }
  // Status transitions use the same document transaction, clocks and history as PCF edits.
  transitionRound(p: string, d: string, round: number, actor: Actor, commit: () => void, hooks?: CommitHooks, removeRegisterId?: string) {
    const { data, rev } = this.load(p, d);
    const result = applyOps(data, [{ type: 'project.set', field: 'currentRound', value: round, baseRev: data.hub.entities['project:currentRound']?.rev || 0 }], actor, rev + 1);
    if (result.conflicts.length) fail('PCF round transition conflict', 409);
    // Only undo of a server-recorded bulk step can remove the register entry that
    // step created, and only after its caller verifies the PCF revision is unchanged.
    if (removeRegisterId) data.roundRegister = data.roundRegister.filter((register: any) => register.id !== removeRegisterId);
    const nextRev = this.save(p, d, data, actor, result.applied, commit, hooks);
    return { rev: nextRev, ...result, data: this.publicData(data) };
  }
  syncProjectFields(
    p: string,
    d: string,
    fields: { planNo?: string; planTitle?: string },
    actor: Actor,
    commit?: () => void,
    hooks?: CommitHooks,
  ) {
    if (!existsSync(this.storedFile(p, d))) return null;
    const { data, rev } = this.load(p, d);
    const ops: Op[] = [];
    if (fields.planNo !== undefined && data.project?.planNo !== fields.planNo) {
      ops.push({ type: 'project.set', field: 'planNo', value: fields.planNo, baseRev: data.hub.entities['project:planNo']?.rev || 0 });
    }
    if (fields.planTitle !== undefined && data.project?.planTitle !== fields.planTitle) {
      ops.push({ type: 'project.set', field: 'planTitle', value: fields.planTitle, baseRev: data.hub.entities['project:planTitle']?.rev || 0 });
    }
    if (!ops.length) return null;
    const result = applyOps(data, ops, actor, rev + 1);
    if (result.conflicts.length) fail('PCF metadata sync conflict', 409);
    const nextRev = this.save(p, d, data, actor, result.applied, commit, hooks);
    return { rev: nextRev, ...result, data: this.publicData(data) };
  }
  publicData(data: PcfData) { const copy = structuredClone(data); delete copy.hub.receipts; return copy; }
  ops(p: string, d: string, body: any, actor: Actor, requestActor?: RequestActor) { return this.opsBatch(p, d, body, actor, requestActor).result; }
  opsBatch(p: string, d: string, body: any, actor: Actor, requestActor?: RequestActor, options?: ApplyOptions & { hooks?: CommitHooks }) {
    if (!Number.isSafeInteger(body.baseRev) || body.baseRev < 1 || !Array.isArray(body.ops) || body.ops.length > 10000) fail('Invalid ops request');
    if (body.batchId !== undefined && !/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(body.batchId)) fail('batchId must be UUID');
    const { data, rev } = this.load(p, d);
    const hash = createHash('sha256').update(JSON.stringify({ clientId: actor.clientId, baseRev: body.baseRev, ops: body.ops, ...(requestActor ? { requestActor: { sub: requestActor.sub, name: requestActor.name } } : {}) })).digest('hex');
    const receipts = (data.hub.receipts || []).filter((r: any) => Date.now() - r.at < 86400000);
    const prior = body.batchId && receipts.find((r: any) => r.id === body.batchId);
    if (prior) {
      if (prior.hash !== hash) fail('batchId reused with different request', 409);
      const historical = prior.result.rev === rev ? data : this.historyData(p, d, prior.result.rev)?.data;
      if (!historical) fail('Replay revision no longer retained; reload current document', 409);
      return { replayed: true, result: { ...prior.result, data: this.publicData(historical) } };
    }
    if (body.baseRev > rev) fail('Future document revision', 409);
    const result = applyOps(data, body.ops as Op[], actor, rev + 1, requestActor, options);
    if (body.batchId) data.hub.receipts = [...receipts, { id: body.batchId, hash, at: Date.now(), result: { rev: result.applied.length ? rev + 1 : rev, ...result } }].slice(-1000);
    const nextRev = result.applied.length ? this.save(p, d, data, actor, result.applied.map(({ entity: _e, entityRev: _r, ...summary }: any) => summary), undefined, options?.hooks) : rev;
    // Receipt-only acknowledgement stays in the authoritative JSON, never in SQLite body columns.
    if (!result.applied.length && body.batchId) {
      const file = this.storedFile(p, d);
      atomicWrite(file, file.endsWith('.html') ? replaceData(readFileSync(file, 'utf8'), data) : JSON.stringify(data));
    }
    return { replayed: false, result: { rev: nextRev, ...result, data: this.publicData(data) } };
  }
  hasOpsReceipt(p: string, d: string, id: string) {
    return (this.load(p, d).data.hub.receipts || []).some((r: any) => r.id === id && Date.now() - r.at < 86400000);
  }
  replacementReplay(p: string, d: string, id: string, hash: string) {
    const { data, rev } = this.load(p, d);
    const prior = (data.hub.receipts || []).find((r: any) => r.id === id && Date.now() - r.at < 86400000);
    if (!prior) return undefined;
    if (prior.hash !== hash || prior.kind !== 'complete-import') fail('batchId reused with different request', 409);
    const historical = prior.result.rev === rev ? data : this.historyData(p, d, prior.result.rev)?.data;
    if (!historical) fail('Replay revision no longer retained; reload current document', 409);
    return { ...prior.result, data: this.publicData(historical) };
  }
  replace(p: string, d: string, body: any, actor: Actor, historyRev?: number, receipt?: { id: string; hash: string }, commit?: () => void) {
    const latest = this.load(p, d); if (body.baseRev !== latest.rev) fail('Document revision conflict', 409);
    let data = body.data;
    if (historyRev !== undefined) { const restored = this.historyData(p, d, historyRev); if (!restored) fail('History not found', 404); data = restored.data; }
    else if (body.html) data = parseHTML(body.html);
    if (!data) fail('Expected data or html');
    if (body.importJSON) { validateJSON(data); const { cleanupLegacyImport } = modelV26; cleanupLegacyImport(data); }
    data = initData(data);
    if (data.documentId !== latest.data.documentId) fail('documentId mismatch', 409);
    // An offline copy cannot select a source export or supply its own merge baselines.
    if (historyRev === undefined) {
      const originals = new Map<string, any>(latest.data.comments.map((c: any) => [c.id, c]));
      for (const c of data.comments) {
        const original = originals.get(c.id);
        delete c.builderPage;
        if (original?.builderPage !== undefined) c.builderPage = original.builderPage;
        const rounds = new Map<string, any>((original?.rounds || []).map((r: any) => [r.id, r]));
        for (const r of c.rounds) {
          const saved = rounds.get(r.id);
          for (const key of ['builderSource', 'builderHash']) {
            delete r[key];
            if (saved?.[key] !== undefined) r[key] = saved[key];
          }
        }
      }
    }
    // Full replacement invalidates ALL editable entity clocks, including tombstones.
    data.hub = structuredClone(latest.data.hub);
    const keys = new Set(Object.keys(data.hub.entities));
    for (const field of Object.keys(data.project)) keys.add('project:' + field);
    for (const field of Object.keys(data.settings)) keys.add('settings:' + field);
    for (const row of data.roundRegister) keys.add('register:' + row.round);
    keys.add('history:circulation'); keys.add('history:approvalHistory');
    // An explicit replacement/restore makes these IDs live again. Keeping their
    // deletion markers would make a later complete-copy merge remove them.
    const activeIds = new Set(data.comments.flatMap((c: any) => [c.id, ...c.rounds.map((r: any) => r.id)]));
    data.hub.tombstones = (data.hub.tombstones || []).filter((t: any) => !activeIds.has(t.id));
    for (const c of latest.data.comments) {
      const live = data.comments.find((x: any) => x.id === c.id);
      for (const record of [c, ...c.rounds]) if (record === c ? !live : !live?.rounds.some((r: any) => r.id === record.id)) data.hub.tombstones.push({ id: record.id, type: record === c ? 'comment' : 'round', parentId: record === c ? null : c.id, clock: latest.rev + 1, at: new Date().toISOString() });
    }
    for (const t of data.deleted) keys.add('deleted:' + t.id);
    for (const c of data.comments) {
      for (const field of ['status', 'meta', 'record']) keys.add('comment:' + c.id + ':' + field);
      c.rev = c.statusRev = c.metaRev = latest.rev + 1;
      for (const r of c.rounds) { for (const field of ['owner', 'reply', 'record', 'initiator', 'responder', 'minHeight']) keys.add('round:' + r.id + ':' + field); r.rev = r.ownerRev = r.replyRev = latest.rev + 1; }
    }
    for (const key of keys) data.hub.entities[key] = { rev: latest.rev + 1, clientId: actor.clientId, clientName: actor.clientName, at: new Date().toISOString() };
    const result = { rev: latest.rev + 1, applied: [{ type: 'document.merge' }], conflicts: [], assigned: {} };
    if (receipt) data.hub.receipts = [...(data.hub.receipts || []).filter((r: any) => Date.now() - r.at < 86400000), { ...receipt, kind: 'complete-import', at: Date.now(), result }].slice(-1000);
    const rev = this.save(p, d, data, actor, [{ type: receipt ? 'document.merge' : historyRev === undefined ? 'document.replace' : 'history.restore' }], commit);
    return receipt ? { ...result, rev, data: this.publicData(data) } : { rev, data: this.publicData(data) };
  }
  private historyData(p: string, d: string, rev: number): { data: PcfData } | undefined {
    const entry = historyEntries(this.historyDir(p, d)).find(item => item.rev === rev);
    if (!entry) return undefined;
    try {
      const text = readFileSync(path.join(this.historyDir(p, d), entry.filename), 'utf8'), data = this.storedData(entry.filename, text);
      if (mayHaveInlineImages(text)) this.images.externalize(p, data);
      return { data };
    }
    catch (error: any) { if (error.code === 'ENOENT') return undefined; throw error; }
  }
  history(p: string, d: string) {
    this.load(p, d); return historyEntries(this.historyDir(p, d));
  }
}
