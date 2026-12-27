import { createHmac, createHash, randomBytes, randomUUID, timingSafeEqual } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, writeFileSync, unlinkSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { PcfStorage, parseHTML, atomicWrite } from './pcf-storage.ts';
import { atomicWriteAsync } from './atomic-write.ts';
import { scriptJSON } from './pcf-html.ts';
import { createZipAsync } from './zip.ts';
import { currentTemplate, splitDataBlock } from './pcf-template.ts';
import { comparableImages } from './pcf-images.ts';
import { cleanContent, entity, applyOps, fail, safeId, cleanupLegacyImport, initData, builderContentHash, roundNumber, type Actor, type PcfData, type Op } from './pcf-model.ts';
import { validateJSON } from './pcf-schema.ts';
import { completeData, completeExport, mergeComplete, restoreServerClocks } from './pcf-complete-merge.ts';
import { roundToLetters } from '../../lib/rounds.ts';
import { MAX_SEND_ALL_DRAWINGS } from '../../lib/send-all.ts';
import { findSendAllReceipt, sendAllArchiveHash } from './send-all.ts';
import { PROJECT_TIME_ZONE } from '../../lib/deadline.ts';
import { coordinatedTransaction, type CommitHooks } from './commit-hooks.ts';

function canonical(v: any): string {
  return JSON.stringify(v, (_k, x) => x && typeof x === 'object' && !Array.isArray(x) ? Object.fromEntries(Object.keys(x).sort().map(k => [k, x[k]])) : x);
}
const equal = (a: any, b: any) => canonical(a) === canonical(b);
const hash = (v: any) => createHash('sha256').update(canonical(v)).digest('hex');
const bodyPart = (v: any) => ({ text: v.text, html: v.html, fill: v.fill || '' });
const replyVersion = (exp: any) => {
  const replyClientId = typeof exp?.replyClientId === 'string' && /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i.test(exp.replyClientId) ? exp.replyClientId.toLowerCase() : null;
  const replySeq = Number.isSafeInteger(exp?.replySeq) && exp.replySeq > 0 ? exp.replySeq as number : null;
  const generated = typeof exp?.replyGeneratedAt === 'string' ? Date.parse(exp.replyGeneratedAt) : NaN;
  return { replyClientId, replySeq, replyGeneratedAt: Number.isFinite(generated) ? generated : null };
};
type ReplyVersion = ReturnType<typeof replyVersion> & { contentHash: string; changed: boolean };
function rejectBuilderRepeat(category: 'duplicate' | 'superseded'): never {
  throw Object.assign(Error(category === 'superseded' ? 'A newer reply from this browser was already imported' : 'This Builder reply was already imported'), { status: 409, replyCategory: category });
}
const insertExportSql = 'INSERT INTO pcf_exports(export_id,project_id,drawing_id,document_id,base_rev,round,exported_at,exported_by_name,exported_by_ip,status,filename,file_path) VALUES(?,?,?,?,?,?,?,?,?,?,?,?)';
const uuid = (v: any) => { if (typeof v !== 'string' || !/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(v)) fail('Expected UUID'); return v as string; };
export function externalData(source: PcfData): PcfData {
  // Explicit allowlist: no hub clocks, receipts, clients, IPs, paths or internal audit history.
  const pick = (v: any, keys: string[]) => Object.fromEntries(keys.map(k => [k, structuredClone(v[k] ?? '')]));
  return {
    schemaVersion: source.schemaVersion, appVersion: '2.6', documentId: source.documentId, updatedAt: source.updatedAt,
    project: { ...pick(source.project, ['name','planTitle','planNo','revision','approval','currentRound']), folder: '' },
    comments: source.comments.map((c: any) => ({ ...pick(c, ['id','number','page','tags','status','createdAt','updatedAt']),
      ...Object.fromEntries(['closedBy','closedById','origin'].filter(k => c[k] !== undefined).map(k => [k, structuredClone(c[k])])),
      rounds: c.rounds.map((r: any) => ({ ...pick(r, ['id','number','initiator','responder','minHeight','createdAt','updatedAt']), ...Object.fromEntries(['initiatorId','responderId','origin'].filter(k => r[k] !== undefined).map(k => [k, structuredClone(r[k])])), owner: cleanContent(r.owner), reply: cleanContent(r.reply) })) })),
    nextCommentNumber: source.nextCommentNumber, deleted: [], circulation: [], approvalHistory: [],
    roundRegister: source.roundRegister.map((r: any) => pick(r, ['id','round','revision','ownerRef','ownerDate','replyRef','replyDate'])),
    approvalControl: pick(source.approvalControl, ['lastOpen','source','reason']), settings: pick(source.settings, ['fontSize','autoSaveSeconds']),
  };
}
let cachedStandaloneSplit: { source: string; prefix: string; suffix: string } | undefined;
export function standaloneHTML(data: PcfData) {
  const source = currentTemplate();
  if (!cachedStandaloneSplit || cachedStandaloneSplit.source !== source) {
    const html = source.replace(/\/\/ PAhub adapter:[\s\S]*?(?=^const TEXT_COLORS=)/m, 'const hubMode=false,hubBase=null;function hubMark(){}\n');
    const start = html.indexOf('if(hubMode){data=hubExternal(data);'), end = html.indexOf("root.querySelector('#pcf-data')", start);
    const stripped = start < 0 ? html : html.slice(0, start) + html.slice(end);
    cachedStandaloneSplit = { source, ...splitDataBlock(stripped) };
  }
  return cachedStandaloneSplit.prefix + scriptJSON(data) + cachedStandaloneSplit.suffix;
}
function hasReplyContent(r: any): boolean {
  const text = String(r?.reply?.text || '').replace(/[\s​-‍﻿]/g, '');
  const htmlText = cleanContent(r.reply).html.replace(/<[^>]*>/g, '')
    .replace(/&nbsp;|&#(?:160|8203|8204|8205|65279);|&#x(?:a0|200b|200c|200d|feff);/gi, '')
    .replace(/[\s​-‍﻿]/g, '');
  return Boolean(text || htmlText || r.reply.images.length);
}
// A malformed returned reply must not abort a preview; treat it as unanswered.
function replied(r: any): boolean { try { return hasReplyContent(r); } catch { return false; } }
const todayInProject = () => new Intl.DateTimeFormat('en-CA', { timeZone: PROJECT_TIME_ZONE, year: 'numeric', month: '2-digit', day: '2-digit' }).format(new Date());
function unansweredPastRounds(data: PcfData, round: number): string[] {
  return data.comments.filter((c: any) => c.status === 'open').flatMap((c: any) =>
    c.rounds.filter((r: any) => r.number < round && !hasReplyContent(r)).map((r: any) => r.id));
}
function readonlyPart(data: PcfData, round: number) {
  const copy: any = { ...data };
  delete copy.updatedAt;
  const writable = new Set<string>(Array.isArray(copy.export?.writableRounds) ? copy.export.writableRounds : []);
  const locked = new Set<string>(Array.isArray(copy.export?.lockedRounds) ? copy.export.lockedRounds : []);
  if (copy.export) {
    const exp: any = { ...copy.export };
    delete exp.ownerHmac;
    // Builder-generated envelope fields are not Owner business data.
    for (const field of ['replyClientId', 'replySeq', 'replyGeneratedAt']) delete exp[field];
    copy.export = exp;
  }
  if (Array.isArray(copy.comments)) {
    copy.comments = copy.comments.map((c: any) => {
      const commentCopy: any = { ...c };
      delete commentCopy.updatedAt;
      if (Array.isArray(commentCopy.rounds)) {
        commentCopy.rounds = commentCopy.rounds.map((r: any) => {
          const roundCopy: any = { ...r };
          delete roundCopy.updatedAt;
          if (c.status === 'open' && !locked.has(r.id) && (r.number === round || writable.has(r.id))) delete roundCopy.reply;
          return roundCopy;
        });
      }
      return commentCopy;
    });
  }
  return copy;
}
function ignoredDiff(base: any, returned: any, prefix = ''): string[] {
  if (equal(base, returned)) return [];
  if (!base || !returned || typeof base !== 'object' || typeof returned !== 'object') return [prefix];
  return [...new Set([...Object.keys(base), ...Object.keys(returned)])].flatMap(k => ignoredDiff(base[k], returned[k], prefix ? prefix + '.' + k : k)).slice(0, 500);
}
const MAX_BUILDER_COMMENTS = 50;
type Addition = { isNew: boolean; commentId: string; roundId: string; number: number; page: string; responder: string; content: ReturnType<typeof cleanContent> };
// Separates records the Builder added from the signed export content. Anything that does not follow
// the rules (one comment round each, at most one follow-up round per open comment, a reply required)
// is reported and dropped. Only whitelisted fields are read from the returned file.
function splitAdditions(base: PcfData, returned: PcfData, round: number) {
  const baseComments = new Map<string, any>(base.comments.map((c: any) => [c.id, c]));
  const baseRoundIds = new Set<string>(base.comments.flatMap((c: any) => c.rounds.map((r: any) => r.id)));
  const additions: Addition[] = [], ignored: Array<{ path: string; reason: string }> = [];
  const text = (v: unknown) => typeof v === 'string' ? v.slice(0, 100) : '';
  let created = 0;
  const take = (commentId: string, r: any, isNew: boolean, number: number, page: unknown, path: string) => {
    let content: ReturnType<typeof cleanContent>;
    try { content = cleanContent(r.reply); } catch { ignored.push({ path, reason: 'Added record has invalid content' }); return; }
    if (!hasReplyContent({ reply: content })) { ignored.push({ path, reason: 'Added record is empty' }); return; }
    additions.push({ isNew, commentId, roundId: r.id, number, page: text(page), responder: text(r.responder), content });
  };
  const comments: any[] = [];
  for (const c of returned.comments) {
    const bc = baseComments.get(c.id);
    if (!bc) {
      const path = 'comments.' + c.id;
      if (c.rounds.length !== 1 || baseRoundIds.has(c.rounds[0].id)) ignored.push({ path, reason: 'A new comment must have exactly one new round' });
      else if (++created > MAX_BUILDER_COMMENTS) ignored.push({ path, reason: 'Too many new comments in one file' });
      else take(c.id, c.rounds[0], true, round, c.page, path);
      continue;
    }
    const own = new Set(bc.rounds.map((r: any) => r.id));
    comments.push({ ...c, rounds: c.rounds.filter((r: any) => own.has(r.id)) });
    const extra = c.rounds.filter((r: any) => !own.has(r.id));
    if (!extra.length) continue;
    const path = 'comments.' + c.id + '.rounds', last = bc.rounds.reduce((a: any, b: any) => !a || b.number > a.number ? b : a, null);
    const answered = last && (replied(last) || replied(c.rounds.find((r: any) => r.id === last.id)));
    if (extra.length > 1 || baseRoundIds.has(extra[0].id)) ignored.push({ path, reason: 'Only one new round per comment is accepted' });
    else if (bc.status !== 'open') ignored.push({ path, reason: 'Comment was closed when exported' });
    else if (!answered) ignored.push({ path, reason: 'The latest round has no reply yet' });
    else take(c.id, extra[0], false, last.number < round ? round : last.number + 1, '', path);
  }
  return { stripped: { ...returned, comments }, additions, ignored };
}
// A Builder reply closes the waiting cycle only when it answers the newest open export of the current round.
export function isAwaitedBuilderExport(storage: PcfStorage, projectId: string, drawingId: string, exportId: string, status: string, currentRound: string) {
  if (status !== 'Waiting Reply') return false;
  const awaiting = storage.db.prepare(`SELECT e.export_id FROM pcf_exports e
    WHERE e.project_id=? AND e.drawing_id=? AND e.round=? AND e.status='exported'
    AND NOT EXISTS (SELECT 1 FROM pcf_complete_exports c WHERE c.export_id=e.export_id)
    ORDER BY e.exported_at DESC,e.rowid DESC LIMIT 1`).get(projectId, drawingId, roundNumber(currentRound));
  return awaiting?.export_id === exportId;
}
export type UnansweredItem = { commentId: string; roundId: string; commentNumber: number; round: number };
export type MergeItem = { id: string; commentId: string; roundId: string; commentNumber: number; field: 'body'|'images'|'deleted'|'page'|'new-comment'|'new-round'|'addition'; base: any; builder: any; server: any; reason: string;
  // Builder-raised records only: the round to create, or the existing round that receives the text instead.
  round?: number; page?: string; responder?: string; targetRoundId?: string };
// What a Builder reply apply wrote, for callers that log or react to it (status, audit).
export type BuilderApplyInfo = { exportId: string; batchId: string; receiptId: string; firstImport: boolean; ops: any[];
  reopen?: { comments: number; rounds: number; clientId: string; clientName: string }; hooks?: CommitHooks };

function newBuilderItems(items: MergeItem[]) {
  const comments = items.filter(x => x.field === 'new-comment').length;
  const rounds = items.filter(x => x.field === 'new-round').length;
  return comments || rounds ? { comments, rounds } : undefined;
}

async function mapWithConcurrency<T, R>(items: T[], concurrency: number, fn: (item: T, index: number) => Promise<R>): Promise<R[]> {
  if (items.length === 0) return [];
  const results = new Array<R>(items.length);
  const workers = Math.min(items.length, Math.max(1, concurrency));
  let cursor = 0;
  const run = async () => {
    while (true) {
      const index = cursor++;
      if (index >= items.length) return;
      results[index] = await fn(items[index], index);
    }
  };
  await Promise.all(Array.from({ length: workers }, () => run()));
  return results;
}

export class PcfExchange {
  private secret: string;
  private batchQueues = new Map<string, Promise<unknown>>();
  constructor(readonly storage: PcfStorage) {
    mkdirSync(storage.dataDir, { recursive: true });
    const file = path.join(storage.dataDir, '.pcf-export-key');
    if (!existsSync(file)) writeFileSync(file, randomBytes(32).toString('hex'), { flag: 'wx', mode: 0o600 });
    this.secret = readFileSync(file, 'utf8').trim();
    if (!/^[a-f0-9]{64}$/.test(this.secret)) throw Error('Invalid persistent PCF export key');
  }
  private mac(v: any) { return createHmac('sha256', this.secret).update('pcf-export-v1:' + canonical(v)).digest('hex'); }
  private matches(a: string, b: string) { return /^[a-f0-9]{64}$/.test(a || '') && timingSafeEqual(Buffer.from(a, 'hex'), Buffer.from(b, 'hex')); }
  list(p: string, d: string) {
    this.storage.load(p, d);
    return this.storage.db.prepare(`SELECT e.*, CASE WHEN c.export_id IS NULL THEN 'builder' ELSE 'complete' END AS export_mode
      FROM pcf_exports e LEFT JOIN pcf_complete_exports c ON c.export_id=e.export_id
      WHERE e.project_id=? AND e.drawing_id=? ORDER BY e.exported_at DESC,e.rowid DESC`).all(p, d);
  }
  // Send All archives, newest first. drawingIds are the full original selection, so the same
  // batchId can regenerate the identical archive later (see batch()).
  batches(p: string) {
    const rows = this.storage.db.prepare('SELECT batch_id,filename,manifest_json FROM pcf_export_batches WHERE project_id=? ORDER BY rowid DESC LIMIT 100').all(p) as any[];
    return rows.map(row => {
      const manifest: any[] = JSON.parse(row.manifest_json), exported = manifest.filter(x => x.status === 'exported');
      const first: any = exported.length ? this.storage.db.prepare('SELECT exported_at FROM pcf_exports WHERE export_id=?').get(exported[0].exportId) : undefined;
      return { batchId: row.batch_id, filename: row.filename, createdAt: first?.exported_at ?? null, exported: exported.length, skipped: manifest.length - exported.length, drawingIds: manifest.map(x => x.drawingId) };
    });
  }
  // Drawings that are Waiting Reply, with their newest still-open export (if any).
  pendingReplies(p: string) {
    const rows = this.storage.db.prepare(`SELECT d.id AS drawingId,d.custom_id AS customId,d.drawing_no AS drawingNo,d.title,d.discipline,d.current_round AS round,
      e.export_id AS exportId,e.exported_at AS exportedAt,e.exported_by_name AS exportedBy
      FROM drawings d LEFT JOIN pcf_index i ON i.project_id=d.project_id AND i.drawing_id=d.id
      LEFT JOIN pcf_exports e ON e.export_id=(SELECT x.export_id FROM pcf_exports x
        WHERE x.project_id=d.project_id AND x.drawing_id=d.id AND x.status='exported'
        AND NOT EXISTS (SELECT 1 FROM pcf_complete_exports c WHERE c.export_id=x.export_id)
        AND (i.current_round IS NULL OR x.round=i.current_round) ORDER BY x.exported_at DESC,x.rowid DESC LIMIT 1)
      WHERE d.project_id=? AND d.status='Waiting Reply' AND COALESCE(d._deleted,0)=0 ORDER BY e.exported_at IS NULL,e.exported_at,d.drawing_no`).all(p) as any[];
    const now = Date.now();
    return rows.map(row => ({ ...row, daysWaiting: row.exportedAt ? Math.max(0, Math.floor((now - Date.parse(row.exportedAt)) / 86400000)) : null }));
  }
  private record(p: string, d: string, id: string) {
    uuid(id); const row: any = this.storage.db.prepare('SELECT * FROM pcf_exports WHERE export_id=? AND project_id=? AND drawing_id=?').get(id, p, d);
    if (!row) fail('exportId does not belong to this drawing', 409); return row;
  }
  private dir(p: string, d: string) { return path.join(this.storage.dataDir, 'pcf', p, d, 'exports'); }
  private file(p: string, d: string, id: string) { return path.join(this.dir(p, d), id + '.html'); }
  download(p: string, d: string, id: string) { const record = this.record(p, d, id); return { record, html: readFileSync(this.file(p, d, id), 'utf8') }; }
  void(p: string, d: string, id: string) { this.record(p, d, id); this.storage.db.prepare("UPDATE pcf_exports SET status='void' WHERE export_id=?").run(id); return { exportId: id, status: 'void' }; }
  // Completes the caller's own transaction: removes an unimported or void baseline.
  discard(p: string, d: string, id: string) {
    const record = this.record(p, d, id);
    if (record.status === 'imported') fail('Imported exports cannot be discarded', 409);
    this.storage.db.prepare('DELETE FROM pcf_exports WHERE export_id=?').run(id);
    const file = this.file(p, d, id);
    if (existsSync(file)) unlinkSync(file);
    return { exportId: id, status: 'discarded' };
  }
  private buildBuilderExport(p: string, d: string, data: PcfData, rev: number, actor: Actor, exportId: string, imageCache?: Map<string, string>) {
    const exportedAt = new Date().toISOString(), round = data.project.currentRound;
    // Strip Hub-only fields before hydrating images so deleted/tombstoned attachments are skipped
    // and cleanContent does not scan megabytes of base64 strings.
    const external = externalData(data);
    this.storage.images.hydrateInPlace(p, external, imageCache);
    const writableRounds = unansweredPastRounds(external, round);
    // What the Builder raised earlier is history now; a follow-up goes into a new round.
    const lockedRounds = external.comments.flatMap((c: any) => c.rounds.filter((r: any) => r.origin === 'builder' && replied(r)).map((r: any) => r.id));
    external.export = { exportId, documentId: data.documentId, baseRev: rev, round, exportedAt, mode: 'builder', allowAdditions: true, ...(writableRounds.length ? { writableRounds } : {}), ...(lockedRounds.length ? { lockedRounds } : {}) };
    external.export.ownerHmac = this.mac(readonlyPart(external, round));
    // Remove the complete hosted adapter, not merely its live credential injection.
    const htmlBuffer = Buffer.from(standaloneHTML(external), 'utf8');
    const filename = String(data.project.planNo || d).replace(/[<>:"/\\|?*\x00-\x1f]/g, '_') + '_' + roundToLetters(round) + '_PCF_' + exportedAt.slice(0, 10) + '.html';
    const file = this.file(p, d, exportId);
    const relPath = path.relative(this.storage.dataDir, file).split(path.sep).join('/');
    return {
      exportId,
      filename,
      baseRev: rev,
      round,
      exportedAt,
      file,
      htmlBuffer,
      dbArgs: [exportId, p, d, data.documentId, rev, round, exportedAt, actor.clientName, actor.ip, 'exported', filename, relPath] as const,
    };
  }
  create(p: string, d: string, actor: Actor, exportId = randomUUID()) {
    // Offline copies are self-contained: image references are re-inlined as data URLs.
    const { data, rev } = this.storage.load(p, d);
    const built = this.buildBuilderExport(p, d, data, rev, actor, exportId);
    atomicWrite(built.file, built.htmlBuffer);
    this.storage.db.prepare(insertExportSql).run(...built.dbArgs);
    return { exportId: built.exportId, filename: built.filename, baseRev: built.baseRev, round: built.round, exportedAt: built.exportedAt, status: 'exported' };
  }
  // Complete offline copy: every business field is preserved; Hub clocks,
  // receipts, client IDs and IPs are removed. The baseline is kept under the
  // ordinary pcf_exports row so a return can be merged three ways.
  createComplete(p: string, d: string, actor: Actor, exportId = randomUUID()) {
    uuid(exportId);
    if (this.storage.db.prepare('SELECT 1 FROM pcf_exports WHERE export_id=?').get(exportId)) fail('exportId already exists', 409);
    const { data, rev } = this.storage.loadHydrated(p, d), exportedAt = new Date().toISOString(), round = data.project.currentRound;
    const complete = completeExport(data, { exportId, documentId: data.documentId, baseRev: rev, round, exportedAt, mode: 'complete' });
    const html = standaloneHTML(complete);
    const filename = String(data.project.planNo || d).replace(/[<>:"/\\|?*\x00-\x1f]/g, '_') + '_' + roundToLetters(round) + '_PCF_' + exportedAt.slice(0, 10) + '_complete.html';
    const file = this.file(p, d, exportId);
    if (existsSync(file)) fail('exportId already exists', 409);
    atomicWrite(file, html);
    const db = this.storage.db;
    let inSavepoint = false;
    try {
      db.exec('SAVEPOINT pcf_complete_export');
      inSavepoint = true;
      db.prepare(insertExportSql).run(exportId, p, d, data.documentId, rev, round, exportedAt, actor.clientName, actor.ip, 'exported', filename, path.relative(this.storage.dataDir, file).split(path.sep).join('/'));
      db.prepare('INSERT INTO pcf_complete_exports VALUES(?)').run(exportId);
      db.exec('RELEASE pcf_complete_export');
    } catch (error) {
      if (inSavepoint) db.exec('ROLLBACK TO pcf_complete_export; RELEASE pcf_complete_export');
      // Do not leave a baseline file without its export row.
      if (existsSync(file)) unlinkSync(file);
      throw error;
    }
    return { exportId, filename, baseRev: rev, round, exportedAt, status: 'exported', mode: 'complete' };
  }
  downloadCompleteJSON(p: string, d: string, id: string) {
    const { record, html } = this.download(p, d, id);
    return { record, data: parseHTML(html) };
  }
  completeHTML(p: string, d: string, actor: Actor) {
    const record = this.createComplete(p, d, actor);
    return { record, html: this.download(p, d, record.exportId).html };
  }
  private serializeBatch<T>(key: string, task: () => Promise<T>): Promise<T> {
    const previous = this.batchQueues.get(key) || Promise.resolve();
    const next = previous.catch(() => {}).then(task);
    this.batchQueues.set(key, next);
    return next.finally(() => {
      if (this.batchQueues.get(key) === next) this.batchQueues.delete(key);
    });
  }
  async batch(p: string, rawIds: unknown, rawBatchId: unknown, actor: Actor) {
    const batchId = uuid(rawBatchId);
    if (!Array.isArray(rawIds) || rawIds.length === 0 || rawIds.length > 500) fail('drawingIds must contain 1 to 500 drawings');
    const ids = rawIds.map(value => safeId(value));
    if (new Set(ids).size !== ids.length) fail('drawingIds must be unique');
    return this.serializeBatch(p + '/' + batchId, async () => {
      const requestHash = sendAllArchiveHash(ids);
      const previous: any = this.storage.db.prepare('SELECT * FROM pcf_export_batches WHERE project_id=? AND batch_id=?').get(p, batchId);
      if (previous && previous.request_hash !== requestHash) fail('batchId already used with different drawingIds', 409);
      // New sends are capped; an archive generated before the cap only replays its original manifest.
      if (!previous) {
        if (ids.length > MAX_SEND_ALL_DRAWINGS) fail('drawingIds must contain 1 to ' + MAX_SEND_ALL_DRAWINGS + ' drawings');
        // A committed Send All batch ID belongs to its rows: never pack a different selection under it.
        const receipt = findSendAllReceipt(this.storage.db, p, batchId);
        if (receipt) {
          const committed = receipt.rows.map(row => row.id);
          if (committed.length !== ids.length || ids.some((id, index) => id !== committed[index])) fail('batchId was committed with different drawingIds', 409);
        }
      }
      type Row = { drawingNo: string; title: string; round: number | string; approval: string; total: number | string; open: number | string; baseRev: number | string; exportId: string; file: string; status: string; reason: string; drawingId: string };
      const safeName = (value: unknown, fallback: string) => String(value || fallback).replace(/[<>:"/\\|?*\x00-\x1f]/g, '-').replace(/[. ]+$/g, '').trim() || fallback;
      const csvCell = (value: unknown) => { const raw = String(value ?? ''), s = typeof value === 'string' && /^\s*[=+\-@]/.test(raw) && raw !== '-' ? "'" + raw : raw; return /[",\r\n]/.test(s) ? '"' + s.replace(/"/g, '""') + '"' : s; };
      const stamp = new Date();
      const date = stamp.getFullYear() + String(stamp.getMonth() + 1).padStart(2, '0') + String(stamp.getDate()).padStart(2, '0');
      const columns = ['drawingNo','title','round','approval','total','open','baseRev','exportId','file','status','reason'] as const;
      const buildManifest = (rows: Row[]) => '\uFEFF' + [columns.join(','), ...rows.map(row => columns.map(key => csvCell(key === 'round' ? roundToLetters(row.round) : row[key])).join(','))].join('\r\n') + '\r\n';

      if (previous) {
        const rows: Row[] = JSON.parse(previous.manifest_json);
        const exportedRows = rows.filter(row => row.status === 'exported');
        for (const row of exportedRows) this.record(p, row.drawingId, row.exportId);
        const files = await mapWithConcurrency(exportedRows, 16, async row => ({
          name: row.file,
          data: await readFile(this.file(p, row.drawingId, row.exportId)),
        }));
        const entries: Array<{ name: string; data: string | Uint8Array }> = [
          ...files,
          { name: 'manifest.csv', data: buildManifest(rows) },
        ];
        const buffer = await createZipAsync(entries, stamp);
        return { filename: previous.filename, buffer };
      }

      const drawings = this.storage.db.prepare(
        'SELECT d.id,d.custom_id,d.drawing_no,d.title,d.current_round,p.name AS project_name FROM drawings d JOIN projects p ON p.id=d.project_id WHERE d.project_id=? AND COALESCE(d._deleted,0)=0'
      ).all(p) as any[];
      const byId = new Map(drawings.map(row => [String(row.id), row]));
      // Validate the entire selection before creating even the first export.
      for (const id of ids) if (!byId.has(id)) fail('Drawing does not belong to this project: ' + id, 400);
      const filename = safeName(drawings[0]?.project_name, p) + '_SendAll_' + date + '-' + String(stamp.getHours()).padStart(2, '0') + String(stamp.getMinutes()).padStart(2, '0') + '.zip';
      const rows: Row[] = [];
      const prepared: Array<ReturnType<PcfExchange['buildBuilderExport']>> = [];
      const entries: Array<{ name: string; data: string | Uint8Array }> = [];
      const used = new Set<string>();
      const imageCache = new Map<string, string>();
      const currentStmt = this.storage.db.prepare('SELECT version,current_round FROM drawings WHERE project_id=? AND id=?');
      for (const id of ids) {
        const drawing = byId.get(id)!;
        if (!existsSync(this.storage.file(p, id))) {
          rows.push({ drawingId: id, drawingNo: drawing.drawing_no, title: drawing.title, round: drawing.current_round, approval: '', total: '', open: '', baseRev: '', exportId: '', file: '', status: 'skipped', reason: 'no PCF' });
          continue;
        }
        // load repairs the index from the authoritative HTML; never export a browser rev.
        const { data, rev } = this.storage.load(p, id);
        const exportId = randomUUID();
        const built = this.buildBuilderExport(p, id, data, rev, actor, exportId, imageCache);
        const current: any = currentStmt.get(p, id);
        const base = [drawing.custom_id || id, drawing.drawing_no, drawing.title, current.version, current.current_round].map(value => safeName(value, '')).join('-');
        let file = base + '.html', suffix = 2;
        while (used.has(file.toLowerCase())) file = base + '_' + suffix++ + '.html';
        used.add(file.toLowerCase());
        prepared.push(built);
        entries.push({ name: file, data: built.htmlBuffer });
        rows.push({ drawingId: id, drawingNo: drawing.drawing_no, title: drawing.title, round: built.round, approval: data.project.approval, total: data.comments.length, open: data.comments.filter((c: any) => c.status === 'open').length, baseRev: built.baseRev, exportId, file, status: 'exported', reason: '' });
      }
      entries.push({ name: 'manifest.csv', data: buildManifest(rows) });

      // Write baseline files and compress the ZIP in parallel; settle all writes before any cleanup
      // so a failed build never leaves orphan files behind from an in-flight rename.
      const writes = mapWithConcurrency(prepared, 16, item => atomicWriteAsync(item.file, item.htmlBuffer));
      let buffer: Buffer;
      try {
        [, buffer] = await Promise.all([writes, createZipAsync(entries, stamp)]);
      } catch (error) {
        await Promise.allSettled([writes]);
        for (const item of prepared) if (existsSync(item.file)) unlinkSync(item.file);
        throw error;
      }

      // Commit all DB records in a single synchronous SAVEPOINT (no awaits inside the savepoint).
      this.storage.db.exec('SAVEPOINT pcf_export_batch');
      try {
        // Re-check after async file writes/ZIP compression in case POST /send-all committed this batchId concurrently.
        const committedReceipt = findSendAllReceipt(this.storage.db, p, batchId);
        if (committedReceipt) {
          const committed = committedReceipt.rows.map(row => row.id);
          if (committed.length !== ids.length || ids.some((id, index) => id !== committed[index])) fail('batchId was committed with different drawingIds', 409);
        }
        const insertExport = this.storage.db.prepare(insertExportSql);
        for (const item of prepared) insertExport.run(...item.dbArgs);
        this.storage.db.prepare('INSERT INTO pcf_export_batches(project_id,batch_id,request_hash,filename,manifest_json) VALUES(?,?,?,?,?)').run(p, batchId, requestHash, filename, JSON.stringify(rows));
        this.storage.db.exec('RELEASE pcf_export_batch');
        return { filename, buffer };
      } catch (error) {
        this.storage.db.exec('ROLLBACK TO pcf_export_batch; RELEASE pcf_export_batch');
        for (const item of prepared) if (existsSync(item.file)) unlinkSync(item.file);
        throw error;
      }
    });
  }
  private returned(body: any): PcfData {
    if (typeof body.html === 'string') return parseHTML(body.html);
    if (body.json && typeof body.json === 'object' && !Array.isArray(body.json)) return structuredClone(body.json);
    fail('Expected returned HTML or complete JSON');
  }
  private returnedHash(body: any) { return hash(body.html ?? body.json); }
  builderRepeat(exportId: string, version: Pick<ReplyVersion, 'contentHash'|'replyClientId'|'replySeq'>) {
    const db = this.storage.db;
    if (db.prepare('SELECT 1 FROM pcf_builder_reply_versions WHERE export_id=? AND content_hash=?').get(exportId, version.contentHash)) return 'duplicate';
    if (!version.replyClientId || !version.replySeq) return null;
    const latest = db.prepare('SELECT MAX(reply_seq) AS seq FROM pcf_builder_reply_versions WHERE export_id=? AND reply_client_id=?').get(exportId, version.replyClientId)?.seq;
    return typeof latest === 'number' ? latest > version.replySeq ? 'superseded' : latest === version.replySeq ? 'duplicate' : null : null;
  }
  preview(p: string, d: string, body: any): any {
    const returned = this.returned(body);
    if (returned.export?.mode === 'complete') return this.previewComplete(p, d, returned, this.returnedHash(body));
    if (typeof body.html !== 'string') fail('Expected returned HTML');
    const live = this.storage.load(p, d);
    // Legacy trash is not part of the reply exchange; do not change signed read-only round history.
    const cleaned = structuredClone(returned); cleaned.deleted ??= []; cleaned.roundRegister ??= []; cleaned.circulation ??= []; cleaned.approvalHistory ??= []; cleanupLegacyImport(cleaned); returned.deleted = cleaned.deleted;
    if (returned.documentId !== live.data.documentId) fail('documentId does not match this drawing', 409);
    if (!returned.export || returned.export.documentId !== live.data.documentId || returned.export.mode !== 'builder') fail('Missing or mismatched builder export metadata', 409);
    const record = this.record(p, d, returned.export.exportId);
    if (record.document_id !== live.data.documentId) fail('Export documentId no longer matches this drawing', 409);
    if (record.status === 'void') fail('This export has been voided', 409);
    const base = parseHTML(this.download(p, d, record.export_id).html), round = Number(record.round);
    if (!Array.isArray(returned.comments)) fail('Invalid returned comments');
    const ids = new Set();
    for (const c of returned.comments) { safeId(c.id); if (ids.has(c.id) || !Array.isArray(c.rounds)) fail('Invalid or duplicate comment ID'); ids.add(c.id); for (const r of c.rounds) { safeId(r.id); if (ids.has(r.id)) fail('Duplicate round ID'); ids.add(r.id); } }
    const expected = this.mac(readonlyPart(base, round));
    const split = base.export.allowAdditions ? splitAdditions(base, returned, round) : { stripped: returned, additions: [] as Addition[], ignored: [] };
    const signed = split.stripped;
    if (!this.matches(base.export.ownerHmac, expected)) fail('Stored export baseline integrity check failed', 500);
    const ownerTampered = !this.matches(returned.export.ownerHmac, expected) || !this.matches(this.mac(readonlyPart(signed, round)), expected);
    const ignored = ignoredDiff(readonlyPart(base, round), readonlyPart(signed, round)).map(path => ({ path, reason: 'Read-only change ignored' }));
    ignored.push(...split.ignored);
    if (!this.matches(returned.export.ownerHmac, expected)) ignored.push({ path: 'export.ownerHmac', reason: 'Signature changed or missing' });
    const automatic: MergeItem[] = [], conflicts: MergeItem[] = [];
    // Signatures above are over the offline (inline) form both copies share. Business comparisons with the
    // stored document use the reference form, so an inline image equals the stored reference of the same bytes.
    const baseRefs = comparableImages(base), returnedRefs = comparableImages(returned);
    const writable = new Set<string>(Array.isArray(base.export?.writableRounds) ? base.export.writableRounds : []);
    const locked = new Set<string>(Array.isArray(base.export?.lockedRounds) ? base.export.lockedRounds : []);
    const unanswered: UnansweredItem[] = [], replies: Array<[string, string, ReturnType<typeof cleanContent>]> = [];
    const returnedComments = new Map(returnedRefs.comments.map((c: any) => [c.id, new Map(c.rounds.map((r: any) => [r.id, r]))])) as Map<string, Map<string, any>>;
    let changed = false;
    for (const bc of baseRefs.comments) for (const br of bc.rounds) {
      if (bc.status !== 'open' || locked.has(br.id) || (br.number !== round && !writable.has(br.id))) continue;
      const rr = returnedComments.get(bc.id)?.get(br.id);
      // Missing rows carry no edit: identify them by their baseline reply.
      const builder = cleanContent(rr ? rr.reply : br.reply);
      replies.push([bc.id, br.id, builder]);
      if (!rr) continue;
      if (!equal(br.reply, builder)) changed = true;
      const sc = live.data.comments.find((c: any) => c.id === bc.id), sr = sc?.rounds.find((r: any) => r.id === br.id);
      // Open record the Builder was asked to answer, still without any reply on either side.
      if (sc && sr && sc.status === 'open' && !replied(rr) && !replied(sr)) unanswered.push({ commentId: bc.id, roundId: br.id, commentNumber: sc.number, round: br.number });
      if (!sr) {
        if (!equal(br.reply, builder)) conflicts.push({ id: br.id + ':deleted', commentId: bc.id, roundId: br.id, commentNumber: bc.number, field: 'deleted', base: br.reply, builder, server: null, reason: 'Server deleted this record; choosing Builder restores it' });
        continue;
      }
      for (const field of ['body','images'] as const) {
        const part = (x: any) => field === 'images' ? x.images : bodyPart(x), b = part(br.reply), mine = part(builder), server = part(sr.reply);
        if (equal(b, mine) || equal(server, mine)) continue;
        const item: MergeItem = { id: br.id + ':' + field, commentId: bc.id, roundId: br.id, commentNumber: sc.number, field, base: b, builder: mine, server, reason: sc.status === 'closed' ? 'Server closed this comment; reopen it before accepting Builder' : 'Both sides changed this reply' };
        (equal(b, server) && sc.status === 'open' ? automatic : conflicts).push(item);
      }
    }
    const pages = new Map<string, string>();
    let approved = false;
    if (split.additions.length) {
      const drawing: any = this.storage.db.prepare('SELECT status,current_round FROM drawings WHERE project_id=? AND id=?').get(p, d);
      // APR may approve the drawing without touching PCF. Approval is checked at import time.
      approved = live.data.project.approval === 'Approved' ||
        (drawing?.status === 'Approved' && live.data.project.approval !== 'Approved with comments');
      const awaited = isAwaitedBuilderExport(this.storage, p, d, record.export_id, drawing?.status, drawing?.current_round);
      const server = comparableImages(live.data);
      const serverIds = new Set<string>([...(live.data.hub?.tombstones || []).map((t: any) => t.id),
        ...(live.data.deleted || []).flatMap((t: any) => [t.data?.id, ...(t.data?.rounds || []).map((r: any) => r.id)])]);
      const usedIds = new Set<string>(server.comments.flatMap((c: any) => [c.id, ...c.rounds.map((r: any) => r.id)]));
      for (const added of split.additions) {
        const sc = server.comments.find((c: any) => c.id === added.commentId), sr = sc?.rounds.find((r: any) => r.id === added.roundId);
        const mine = cleanContent(returnedComments.get(added.commentId)!.get(added.roundId).reply);
        if (added.isNew) pages.set(added.commentId, added.page);
        replies.push([added.commentId, added.roundId, mine]); changed = true;
        const path = 'comments.' + added.commentId;
        const item: MergeItem = { id: added.roundId + ':add', commentId: added.commentId, roundId: added.roundId, commentNumber: sc?.number ?? 0, field: added.isNew ? 'new-comment' : 'new-round', round: added.number, page: added.page, responder: added.responder, base: null, builder: mine, server: null, reason: 'Raised by the Builder' };
        const conflict = (reason: string) => conflicts.push({ ...item, reason });
        if (sr) {
          if (sr.origin !== 'builder' || sr.builderSource !== record.export_id) {
            ignored.push({ path, reason: 'Added record ID belongs to another export or is already in use' }); continue;
          }
          // Page and reply are independent edits. Do not undo an Owner edit when the Builder left that field alone.
          if (added.isNew && sc.page !== added.page && sc.builderPage !== added.page) {
            const page: MergeItem = { ...item, field: 'page', id: added.roundId + ':page', base: sc.builderPage, builder: added.page, server: sc.page,
              reason: sc.status === 'closed' ? 'Reopen the comment before editing its page' : 'Builder changed the page reference' };
            (sc.status === 'open' && sc.page === sc.builderPage ? automatic : conflicts).push(page);
          }
          const current = cleanContent(sr.reply), incomingHash = builderContentHash(mine);
          if (incomingHash === sr.builderHash || incomingHash === builderContentHash(current)) continue;
          item.field = 'addition'; item.server = current; item.reason = 'Builder changed this entry after it was imported';
          if (sc.status === 'closed') conflict('Server closed this comment; reopen it before accepting Builder');
          else if (builderContentHash(current) === sr.builderHash) automatic.push(item);
          else conflict('Both sides changed this reply');
        } else if (serverIds.has(added.roundId) || (added.isNew && (serverIds.has(added.commentId) || usedIds.has(added.commentId)))) {
          ignored.push({ path, reason: 'Added record was deleted on the server or its ID is in use; it is not restored' });
        } else if (usedIds.has(added.roundId)) {
          ignored.push({ path, reason: 'Added record ID is already in use' });
        } else if (!added.isNew && !sc) {
          ignored.push({ path, reason: 'The server deleted this comment; the new round was not imported' });
        } else {
          const same = sc?.rounds.find((r: any) => r.number === added.number);
          if (sc?.status === 'closed') conflict('Server closed this comment; reopen it before accepting Builder');
          else if (same) { item.targetRoundId = same.id; item.server = cleanContent(same.reply); conflict('The server already has this round; choosing Builder writes into its reply'); }
          else if (sc?.rounds.some((r: any) => r.number > added.number)) conflict('The server already has a later round');
          else if (added.number > live.data.project.currentRound && !awaited && !approved) conflict('This reply does not answer the pending export; accepting Builder advances the drawing round');
          else automatic.push(item);
        }
      }
    }
    const byId = (a: string, b: string) => a < b ? -1 : a > b ? 1 : 0;
    replies.sort((a, b) => byId(a[0], b[0]) || byId(a[1], b[1]));
    const version: ReplyVersion = { ...replyVersion(returned.export), changed, contentHash: hash(replies.map(([c, r, reply]) =>
      [c, r, { ...reply, ...(pages.has(c) ? { page: pages.get(c) } : {}), images: reply.images.map(({ id: _id, ...image }: { id: string; [key: string]: unknown }) => image) }])) };
    const repeatCategory = this.builderRepeat(record.export_id, version);
    const reopen = approved && !repeatCategory ? newBuilderItems([...automatic, ...conflicts]) : undefined;
    const payload = { p, d, exportId: record.export_id, rev: live.rev, hash: hash(body.html), requiresReopen: !!reopen, expires: Date.now() + 30 * 60000 };
    const token = Buffer.from(JSON.stringify(payload)).toString('base64url');
    return { exportId: record.export_id, baseRev: record.base_rev, serverRev: live.rev, round, ownerTampered, repeated: !!repeatCategory, repeatCategory, version, previouslyImported: record.status === 'imported', automatic, conflicts, ignored, unanswered, reopen, previewToken: token + '.' + this.mac(payload) };
  }
  private completeBaseline(p: string, d: string, returned: PcfData, live: { data: PcfData; rev: number }) {
    if (returned.documentId !== live.data.documentId) fail('documentId does not match this drawing', 409);
    const exportId = returned.export?.exportId;
    if (!exportId || returned.export.mode !== 'complete' || returned.export.documentId !== live.data.documentId) fail('Missing or mismatched complete export metadata', 409);
    const record = this.record(p, d, exportId);
    if (record.document_id !== live.data.documentId) fail('Export documentId no longer matches this drawing', 409);
    if (record.status === 'void') fail('This export has been voided', 409);
    const base = parseHTML(this.download(p, d, record.export_id).html);
    if (base.export?.mode !== 'complete') fail('Stored baseline is not a complete copy', 500);
    return { record, base };
  }
  // Returns a complete copy merged three ways against its baseline. Local and
  // server sides are compared without Hub internals so clocks never register
  // as business changes. Server tombstones are applied afterwards.
  private completeResult(p: string, d: string, returned: PcfData, choices?: Record<string, any>) {
    const live = this.storage.load(p, d);
    const { record, base: inlineBase } = this.completeBaseline(p, d, returned, live);
    // The baseline and the returned copy are offline (inline images); the stored document holds references.
    const base = comparableImages(inlineBase);
    const local = completeData(comparableImages(this.validateComplete(returned)));
    const server = completeData(live.data);
    const tombstones: any[] = (live.data.hub?.tombstones || []);
    const tombstoned = new Set<string>();
    // Older Hub versions retained tombstones when restoring a snapshot.
    // The live copy wins over those stale markers, not over real deletions.
    const liveIds = new Set(live.data.comments.flatMap((c: any) => [c.id, ...c.rounds.map((r: any) => r.id)]));
    for (const t of tombstones) {
      if (!liveIds.has(t.id)) tombstoned.add(t.id);
      if (t.type === 'comment') for (const round of (t.data?.rounds || [])) if (!liveIds.has(round.id)) tombstoned.add(round.id);
    }
    // Server tombstones are final. Any difference touching one is resolved to
    // the server copy instead of asking the user to resurrect the record.
    const decisions = { ...(choices || {}) };
    const preliminary = mergeComplete({ base: completeData(base), local, server });
    for (const conflict of preliminary.conflicts) {
      if (tombstoned.has(conflict.commentId || '') || tombstoned.has(conflict.roundId || '')) decisions[conflict.id] = { choice: 'server' };
    }
    const result = mergeComplete({ base: completeData(base), local, server, ...(choices ? { choices: decisions } : {}) });
    // Deleted records must not come back through a stale complete copy.
    const stripDeleted = (value: any) => {
      if (Array.isArray(value)) {
        for (let i = value.length - 1; i >= 0; i--) if (value[i] && typeof value[i].id === 'string' && tombstoned.has(value[i].id)) value.splice(i, 1); else stripDeleted(value[i]);
      } else if (value && typeof value === 'object') for (const key of Object.keys(value)) stripDeleted(value[key]);
    };
    stripDeleted(result.data.comments || []);
    stripDeleted(result.data.deleted || []);
    return { result, record, live, tombstoned };
  }
  private validateComplete(returned: PcfData) {
    // Untrusted complete copies are validated before structural merging. No
    // cleanupLegacyImport: deleted records and empty-round history must survive.
    const copy = structuredClone(returned);
    delete copy.export;
    validateJSON(copy);
    return copy;
  }
  previewComplete(p: string, d: string, returned: PcfData, requestHash: string) {
    const { result, record, live, tombstoned } = this.completeResult(p, d, returned);
    // Tombstoned records are not business differences; the server copy wins.
    const conflicts = result.conflicts
      .filter(conflict => !tombstoned.has(conflict.commentId || '') && !tombstoned.has(conflict.roundId || ''))
      .map(conflict => ({ ...conflict, resolution: conflict.serverMissing ? null : conflict.server }));
    const payload = { p, d, exportId: record.export_id, rev: live.rev, hash: requestHash, expires: Date.now() + 30 * 60000 };
    const token = Buffer.from(JSON.stringify(payload)).toString('base64url');
    return {
      mode: 'complete', exportId: record.export_id, baseRev: record.base_rev, serverRev: live.rev, round: Number(record.round),
      ownerTampered: false, repeated: record.status === 'imported', automatic: [], conflicts, ignored: [],
      previewToken: token + '.' + this.mac(payload),
    };
  }
  private applyComplete(p: string, d: string, body: any, returned: PcfData, requestedBy: Actor, receipt: { id: string; hash: string }) {
    const { result, record } = this.completeResult(p, d, returned, body.choices || {});
    if (record.status === 'imported' && body.overwrite !== true) fail('This complete copy was already imported; explicitly allow another merge', 409);
    const live = this.storage.load(p, d);
    const data = restoreServerClocks(result.data, live.data);
    if (data.documentId !== live.data.documentId) fail('documentId mismatch', 409);
    // Reconcile derived numbering/approval before validating the combined document;
    // conflict choices are untrusted inputs too, not only the returned copy.
    initData(data);
    validateJSON(data);
    const actor = { clientId: requestedBy.clientId, clientName: 'Complete copy import (' + record.export_id + ')', ip: requestedBy.ip };
    const applied = this.storage.replace(p, d, { baseRev: live.rev, data: initData(data) }, actor, undefined, receipt, () => {
      this.storage.db.prepare("UPDATE pcf_exports SET status='imported' WHERE export_id=? AND status!='void'").run(record.export_id);
    });
    return { replayed: false, result: applied, actor };
  }
  // Complete-copy receipts are committed in authoritative JSON with the data.
  // A lost response or process crash never applies the same merge twice.
  private applyCompleteReceipt(p: string, d: string, body: any, returned: PcfData, requestedBy: Actor) {
    const batchId = uuid(body.batchId), file = path.join(this.storage.dataDir, 'pcf', p, d, 'imports', batchId + '.json');
    const { adminPassword: _password, ...safeBody } = body;
    const requestHash = hash({ body: safeBody, requestedBy: requestedBy.clientId });
    const replay = this.storage.replacementReplay(p, d, batchId, requestHash);
    if (replay) return { replayed: true, result: replay, actor: { ...requestedBy, clientName: 'Complete copy import (' + returned.export.exportId + ')' } };
    if (existsSync(file)) {
      const prepared = JSON.parse(readFileSync(file, 'utf8'));
      if (prepared.hash !== requestHash) fail('batchId reused with a different import', 409);
      if (prepared.result) return { replayed: true, result: prepared.result, actor: prepared.actor };
    }
    const preview = this.preview(p, d, body);
    try {
      const [value, signature] = String(body.previewToken || '').split('.'), payload = JSON.parse(Buffer.from(value, 'base64url').toString('utf8'));
      if (!this.matches(signature, this.mac(payload)) || payload.p !== p || payload.d !== d || payload.exportId !== preview.exportId || payload.hash !== this.returnedHash(body) || payload.rev !== preview.serverRev || payload.expires <= Date.now()) fail('Preview expired or server changed; preview again', 409);
    } catch (e: any) { if (e.status) throw e; fail('Invalid preview token', 409); }
    if (preview.repeated && body.overwrite !== true) fail('This complete copy was already imported; explicitly allow another merge', 409);
    this.storage.images.externalize(p, structuredClone(returned));
    return this.applyComplete(p, d, body, returned, requestedBy, { id: batchId, hash: requestHash });
  }
  private builderReceipt(p: string, d: string, receiptId: string) {
    return path.join(this.storage.dataDir, 'pcf', p, d, 'imports', uuid(receiptId) + '.json');
  }
  hasBuilderReceipt(p: string, d: string, receiptId: string) { return existsSync(this.builderReceipt(p, d, receiptId)); }
  apply(p: string, d: string, body: any, requestedBy: Actor, afterApply?: (applied: BuilderApplyInfo) => void, bulkReceiptId?: string) {
    const returned = this.returned(body);
    if (returned.export?.mode === 'complete') return this.applyCompleteReceipt(p, d, body, returned, requestedBy);
    const batchId = uuid(body.batchId), receiptId = bulkReceiptId ? uuid(bulkReceiptId) : batchId;
    const file = this.builderReceipt(p, d, receiptId);
    // The bulk route refreshes its preview token on retries; the stable file and batch identify the request.
    const { adminPassword: _password, previewToken, ...safeBody } = body;
    const requestHash = hash({ body: bulkReceiptId ? safeBody : { ...safeBody, previewToken }, requestedBy: requestedBy.clientId });
    let prepared: any;
    const recovering = existsSync(file);
    if (recovering) {
      prepared = JSON.parse(readFileSync(file, 'utf8'));
      if (prepared.hash !== requestHash) fail('batchId reused with a different import', 409);
      if (prepared.result) return { replayed: true, result: prepared.result, actor: prepared.actor };
    } else {
      const preview = this.preview(p, d, body);
      try {
        const [value, signature] = String(body.previewToken || '').split('.'), payload = JSON.parse(Buffer.from(value, 'base64url').toString('utf8'));
        if (!this.matches(signature, this.mac(payload)) || payload.p !== p || payload.d !== d || payload.exportId !== preview.exportId || payload.hash !== hash(body.html) || payload.rev !== preview.serverRev || !!payload.requiresReopen !== !!preview.reopen || payload.expires <= Date.now()) fail('Preview expired or server changed; preview again', 409);
      } catch (e: any) { if (e.status) throw e; fail('Invalid preview token', 409); }
      if (preview.repeatCategory) rejectBuilderRepeat(preview.repeatCategory);
      // Store the returned file's images (content addressed) so accepted references resolve.
      this.storage.images.externalize(p, structuredClone(returned));
      if (preview.ownerTampered) {
        if (body.ignoreOwner !== true) fail('Read-only content changed; administrator confirmation required', 409);
        const adminPassword = process.env.ADMIN_PASSWORD?.trim();
        if (!adminPassword) fail('Owner content overrides are disabled: ADMIN_PASSWORD is not set', 403);
        if (body.adminPassword !== adminPassword) fail('Administrator password required to ignore tampered Owner content', 403);
      }
      const choices = body.choices || {}, valid = new Set(preview.conflicts.map((x: any) => x.id));
      if (Object.keys(choices).some(k => !valid.has(k))) fail('Unknown conflict choice');
      const selected = [...preview.automatic.map((item: any) => ({ item, value: item.builder })), ...preview.conflicts.flatMap((item: any) => {
        const choice = choices[item.id]; if (!choice || !['builder','server','merge'].includes(choice.choice)) fail('Every conflict needs a decision');
        if (choice.choice === 'server') return [];
        return [{ item, value: choice.choice === 'merge' ? choice.value : item.builder }];
      })];
      const live = this.storage.load(p, d), ops: Op[] = [], restored = new Set(), updates = new Map<string, any>(), repliedRounds = new Set<number>();
      const accepted = preview.reopen && newBuilderItems(selected.map(x => x.item));
      const reopen = accepted && { ...accepted, clientId: requestedBy.clientId, clientName: requestedBy.clientName };
      if (reopen) {
        if (bulkReceiptId || body.confirmReopen !== true) fail('Confirm reopening the approved drawing before importing Builder additions', 409);
        if (live.data.project.approval !== 'Under review') {
          ops.push({ type: 'project.set', field: 'approval', value: 'Under review', baseRev: entity(live.data, 'project:approval').rev });
        }
      }
      let advanceTo = 0;
      for (const { item, value } of selected) {
        let c = live.data.comments.find((c: any) => c.id === item.commentId), r = c?.rounds.find((r: any) => r.id === item.roundId);
        if (item.field === 'page') {
          if (typeof value !== 'string') fail('Invalid page reference');
          ops.push({ type: 'comment.meta', commentId: item.commentId, value: { page: value.slice(0, 100) }, builderPage: item.builder, baseRev: entity(live.data, 'comment:' + item.commentId + ':meta').rev });
          continue;
        }
        if (['new-comment', 'new-round', 'addition'].includes(item.field)) {
          if (c?.status === 'closed') fail('Reopen the server comment before accepting Builder', 409);
          if (item.targetRoundId) {
            ops.push({ type: 'content.set', commentId: item.commentId, roundId: item.targetRoundId, side: 'reply', value: cleanContent(value), baseRev: entity(live.data, 'round:' + item.targetRoundId + ':reply').rev });
          } else {
            ops.push({ type: 'builder.import', source: preview.exportId, builderHash: builderContentHash(item.builder), commentId: item.commentId, roundId: item.roundId, number: item.round, page: item.page, responder: item.responder, value: cleanContent(value) });
            // A confirmed reopen or a conflict decision can accept a follow-up beyond the live round.
            if ((reopen || preview.conflicts.includes(item)) && item.round > live.data.project.currentRound) advanceTo = Math.max(advanceTo, item.round);
          }
          repliedRounds.add(preview.round);
          continue;
        }
        if (item.field === 'deleted') {
          const t = live.data.deleted.find((t: any) => t.type === 'comment' ? t.data.id === item.commentId : t.parentId === item.commentId && t.data.id === item.roundId);
          if (!t) fail('Deleted record cannot be restored; choose Server or recover it separately', 409);
          if (!restored.has(t.id)) { ops.push({ type: 'record.restore', deleteId: t.id, baseRev: entity(live.data, 'deleted:' + t.id).rev }); restored.add(t.id); }
          if (t.type === 'comment') c = t.data;
          r = t.type === 'round' ? t.data : c.rounds.find((r: any) => r.id === item.roundId);
        }
        if (!c || !r || c.status === 'closed') fail('Reopen the server comment before accepting Builder', 409);
        const valueNow = updates.get(item.roundId) || structuredClone(r.reply);
        if (item.field === 'deleted') Object.assign(valueNow, cleanContent(value));
        else if (item.field === 'body') Object.assign(valueNow, bodyPart(value));
        else valueNow.images = value;
        updates.set(item.roundId, cleanContent(valueNow));
        if (Number.isSafeInteger(r.number)) repliedRounds.add(r.number);
      }
      for (const [roundId, value] of updates) {
        const item = selected.find(x => x.item.roundId === roundId)!.item;
        ops.push({ type: 'content.set', commentId: item.commentId, roundId, side: 'reply', value, baseRev: entity(live.data, 'round:' + roundId + ':reply').rev });
      }
      // Record the Builder reply date for each answered round that has none yet. A date already
      // registered (typed by hand or from an earlier import) is never overwritten.
      const replyDate = todayInProject();
      for (const number of [...repliedRounds].sort((a, b) => a - b)) {
        if (live.data.roundRegister.find((x: any) => x.round === number)?.replyDate) continue;
        ops.push({ type: 'roundRegister.set', round: number, value: { replyDate }, baseRev: entity(live.data, 'register:' + number).rev });
      }
      if (advanceTo) {
        const drawing: any = this.storage.db.prepare('SELECT status,current_round FROM drawings WHERE project_id=? AND id=?').get(p, d);
        // The awaited export still advances through Waiting Reply -> Reviewing after this apply.
        if (!(reopen && drawing?.status === 'Waiting Reply') && !isAwaitedBuilderExport(this.storage, p, d, preview.exportId, drawing?.status, drawing?.current_round))
          ops.push({ type: 'project.set', field: 'currentRound', value: advanceTo, baseRev: entity(live.data, 'project:currentRound').rev });
      }
      const actor = { clientId: requestedBy.clientId, clientName: 'Builder import (' + preview.exportId + ')', ip: requestedBy.ip };
      const check = applyOps(structuredClone(live.data), ops, actor, live.rev + 1, undefined, { builderImport: true });
      if (check.conflicts.length) fail('Import cannot be applied atomically; preview again or restore/reopen the record first', 409);
      prepared = { hash: requestHash, exportId: preview.exportId, version: preview.version, actor, batchId, reopen, body: { baseRev: live.rev, batchId: receiptId, ops } };
      atomicWrite(file, JSON.stringify(prepared));
    }
    const record = this.record(p, d, prepared.exportId);
    if (record.status === 'void') fail('This export has been voided', 409);
    if (recovering && prepared.version) {
      const category = this.builderRepeat(prepared.exportId, prepared.version);
      // An intent may exist even if the PCF write failed. Don't apply a now-stale
      // version on retry. If it already committed, only replay its actual receipt.
      if (!this.storage.hasOpsReceipt(p, d, receiptId)) {
        if (category) rejectBuilderRepeat(category);
        if (prepared.reopen || prepared.body.ops.some((op: Op) => op.type === 'builder.import')) {
          const fresh = this.preview(p, d, body);
          if (fresh.serverRev !== prepared.body.baseRev || !!fresh.reopen !== !!prepared.reopen)
            fail('Drawing changed before import recovery; preview again', 409);
        }
      }
    }
    const db = this.storage.db;
    const applyPrepared = (hooks?: CommitHooks) => {
      const outcome = this.storage.opsBatch(p, d, prepared.body, prepared.actor, undefined, { builderImport: true, hooks });
      if (outcome.result.conflicts.length) fail('Server changed while recovering import; manual recovery required', 409);
      if (outcome.result.applied.length && afterApply) {
        // Recovery also runs this callback after an ops receipt replay. The audit
        // and first-import guard keep it safe until the exchange receipt is saved.
        afterApply({ exportId: prepared.exportId, batchId: prepared.batchId ?? prepared.body.batchId,
          receiptId, firstImport: record.status !== 'imported', ops: prepared.body.ops, reopen: prepared.reopen, hooks });
        const latest = this.storage.load(p, d);
        outcome.result = { ...outcome.result, rev: latest.rev, data: this.storage.publicData(latest.data) };
      }
      db.exec('SAVEPOINT builder_reply_version');
      try {
        const version = prepared.version as ReplyVersion | undefined;
        if (version?.changed) db.prepare('INSERT OR IGNORE INTO pcf_builder_reply_versions VALUES(?,?,?,?,?)')
          .run(prepared.exportId, receiptId, version.contentHash, version.replyClientId, version.replySeq);
        if (outcome.result.applied.length || !version) db.prepare("UPDATE pcf_exports SET status='imported' WHERE export_id=? AND status!='void'").run(prepared.exportId);
        db.exec('RELEASE builder_reply_version');
      } catch (error) {
        db.exec('ROLLBACK TO builder_reply_version; RELEASE builder_reply_version');
        throw error;
      }
      return outcome;
    };
    // A confirmed reopen changes the PCF, drawing, sign-offs and audit as a unit.
    const outcome = prepared.reopen ? coordinatedTransaction(db, 'builder_reopen', applyPrepared) : applyPrepared();
    prepared.result = outcome.result; atomicWrite(file, JSON.stringify(prepared));
    return { ...outcome, actor: prepared.actor };
  }
}
