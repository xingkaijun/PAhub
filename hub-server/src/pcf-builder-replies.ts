import { writeAudit } from './audit.ts';
import { createHash, randomUUID } from 'node:crypto';
import { mkdirSync, readFileSync, writeFileSync, readdirSync, existsSync, renameSync, statSync } from 'node:fs';
import path from 'node:path';
import { inflateRawSync } from 'node:zlib';
import type { PcfStorage } from './pcf-storage.ts';
import { isAwaitedBuilderExport, type PcfExchange, type BuilderApplyInfo } from './pcf-exchange.ts';
import type { PcfRealtime } from './pcf-realtime.ts';
import { parseHTML } from './pcf-storage.ts';
import { transitionDrawingStatus } from './drawing-status.ts';
import { afterCommit } from './commit-hooks.ts';
import { clearRoundSignoffs, hasActiveSignoff, type TrackerSnapshot } from './round-signoffs.ts';
import { roundToLetters } from '../../lib/rounds.ts';

// Matches Send All, which exports up to 500 drawings in one batch.
const MAX_FILES = Number(process.env.MAX_BUILDER_REPLY_FILES || 500);
const MAX_BYTES = Number(process.env.MAX_BUILDER_REPLY_BYTES || 400 * 1024 * 1024);
const MAX_UNPACKED = Number(process.env.MAX_BUILDER_REPLY_UNPACKED_BYTES || 1536 * 1024 * 1024);
const MIB = 1024 * 1024;
const validUuid = (value: unknown): value is string => typeof value === 'string' && /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(value);
type Input = { name: string; bytes: Buffer; lastModified: number };
// Rename over the manifest so a killed hub never leaves it half written.
function writeManifest(file: string, manifest: unknown) {
  writeFileSync(file + '.tmp', JSON.stringify(manifest, null, 2));
  renameSync(file + '.tmp', file);
}
// Persist one row on top of the current file, so progress survives a restart and other rows are not overwritten.
function saveRow(file: string, row: any) {
  const manifest = JSON.parse(readFileSync(file, 'utf8'));
  manifest.rows = manifest.rows.map((old: any) => old.id === row.id ? row : old);
  writeManifest(file, manifest);
}
const reopenWarning = 'Approved drawing. Review the new Builder items individually before reopening.';
const replyReason = {
  duplicate: 'This reply content or version was already imported.',
  superseded: 'A newer reply from the same browser supersedes this file.',
};
// A request may contain multiple returns for one drawing. Keep its batch ID in
// the audit but scope the internal ops/intent receipt to each selected file.
function bulkReceipt(batchId: string, fileId: string) {
  const id = createHash('sha256').update(`builder-bulk:${batchId}:${fileId}`).digest('hex');
  return `${id.slice(0,8)}-${id.slice(8,12)}-8${id.slice(13,16)}-8${id.slice(17,20)}-${id.slice(20,32)}`;
}

// A historical Builder reply is valid correspondence, but it must not close
// the waiting cycle of a different dispatch or advance the live drawing round.
export function updateBuilderReplyPapcStatus(storage: PcfStorage, realtime: PcfRealtime, projectId: string, drawingId: string, exportId: string) {
  const row: any = storage.db.prepare('SELECT status,current_round FROM drawings WHERE project_id=? AND id=? AND COALESCE(_deleted,0)=0').get(projectId, drawingId);
  if (!row) throw Error('PAPC drawing no longer exists');
  if (!isAwaitedBuilderExport(storage, projectId, drawingId, exportId, row.status, row.current_round)) return `status unchanged (${row.status})`;
  transitionDrawingStatus(storage, realtime, projectId, drawingId, 'Reviewing', `Builder import (${exportId})`);
  return 'Reviewing';
}

// One BUILDER_REPLY audit row per applied Builder reply import, so the Daily Log (Server) shows imports that
// change no comment counts and no status.
// Idempotent per drawing + export + internal file receipt; retain the external batch ID for audit correlation.
function builderAudit(storage: PcfStorage, projectId: string, drawingId: string, info: BuilderApplyInfo) {
  return storage.db.prepare(`SELECT json_extract(detail,'$.status') AS status FROM audit_log
    WHERE project_id=? AND row_id=? AND action='BUILDER_REPLY' AND json_extract(detail,'$.exportId')=?
      AND COALESCE(json_extract(detail,'$.receiptId'),json_extract(detail,'$.batchId'))=?`)
    .get(projectId, drawingId, info.exportId, info.receiptId);
}
export function recordBuilderReplyImport(storage: PcfStorage, projectId: string, drawingId: string, info: BuilderApplyInfo, statusBefore: string, via: 'bulk' | 'pcf', cleared?: TrackerSnapshot) {
  const db = storage.db;
  if (builderAudit(storage, projectId, drawingId, info)) return false;
  const row: any = db.prepare('SELECT custom_id,drawing_no,status FROM drawings WHERE project_id=? AND id=?').get(projectId, drawingId) || {};
  const exported: any = db.prepare('SELECT round FROM pcf_exports WHERE project_id=? AND export_id=?').get(projectId, info.exportId);
  const replies = new Set((info.ops || []).filter((op: any) => op?.type === 'builder.import' || (op?.type === 'content.set' && op.side === 'reply')).map((op: any) => op.roundId)).size;
  const statusAfter = String(row.status || statusBefore || '');
  const status = statusBefore !== statusAfter ? `${statusBefore} -> ${statusAfter}` : `unchanged (${statusAfter})`;
  const detail = {
    customId: row.custom_id || '', drawingNo: row.drawing_no || '', exportId: info.exportId, batchId: info.batchId, receiptId: info.receiptId,
    round: exported ? roundToLetters(Number(exported.round)) : '', replies, status, statusFrom: statusBefore, statusTo: statusAfter,
    via, source: via === 'bulk' ? 'Builder reply import (bulk)' : 'Builder reply import (PCF)',
    ...(info.reopen && { reopened: info.reopen, reason: 'Approved drawing reopened for new Builder comments or rounds' }),
    ...(cleared && hasActiveSignoff(cleared) && { clearedSignoffs: cleared }),
  };
  writeAudit(db,{table:'drawings',rowId:drawingId,projectId,action:'BUILDER_REPLY',detail,createdAt:new Date().toISOString()});
  return true;
}

// Caller holds storage.serial(projectId, drawingId). Confirmed reopens also pass rollback hooks for PCF writes.
export function completeBuilderReplyImport(storage: PcfStorage, realtime: PcfRealtime, projectId: string, drawingId: string, info: BuilderApplyInfo, via: 'bulk' | 'pcf') {
  const prior = builderAudit(storage, projectId, drawingId, info);
  if (prior) return String(prior.status).endsWith('-> Reviewing') ? 'Reviewing' : `status ${prior.status}`;
  const before: any = storage.db.prepare('SELECT status FROM drawings WHERE project_id=? AND id=? AND COALESCE(_deleted,0)=0').get(projectId, drawingId);
  if (info.reopen) {
    const cleared = clearRoundSignoffs(storage.db, projectId, drawingId);
    transitionDrawingStatus(storage, realtime, projectId, drawingId, 'Reviewing', `Reopened for Builder additions (${info.exportId})`, undefined, info.hooks);
    recordBuilderReplyImport(storage, projectId, drawingId, info, before.status, via, cleared);
    afterCommit(info.hooks, () => realtime.projectChanged(projectId, drawingId, ['status', 'reviewTracker', 'currentRound', 'reviewDeadline']));
    return 'Reviewing';
  }
  const state = info.firstImport ? updateBuilderReplyPapcStatus(storage, realtime, projectId, drawingId, info.exportId) : `status unchanged (${before?.status || ''})`;
  recordBuilderReplyImport(storage, projectId, drawingId, info, String(before?.status || ''), via);
  return state;
}

function zipEntries(bytes: Buffer): Array<{ name: string; bytes?: Buffer; error?: string; lastModified?: number }> {
  let eocd = -1;
  for (let i = Math.max(0, bytes.length - 65557); i <= bytes.length - 22; i++) if (bytes.readUInt32LE(i) === 0x06054b50) eocd = i;
  if (eocd < 0) throw Error('Invalid ZIP: end record missing');
  const count = bytes.readUInt16LE(eocd + 10), centralSize = bytes.readUInt32LE(eocd + 12), centralOffset = bytes.readUInt32LE(eocd + 16);
  if (count > MAX_FILES * 20 || centralOffset + centralSize > eocd) throw Error('Invalid ZIP directory');
  const result = []; let cursor = centralOffset, total = 0;
  for (let i = 0; i < count; i++) {
    if (bytes.readUInt32LE(cursor) !== 0x02014b50) throw Error('Invalid ZIP entry');
    const flags = bytes.readUInt16LE(cursor + 8), method = bytes.readUInt16LE(cursor + 10), crc = bytes.readUInt32LE(cursor + 16), compressed = bytes.readUInt32LE(cursor + 20), size = bytes.readUInt32LE(cursor + 24), n = bytes.readUInt16LE(cursor + 28), x = bytes.readUInt16LE(cursor + 30), c = bytes.readUInt16LE(cursor + 32), external = bytes.readUInt32LE(cursor + 38), local = bytes.readUInt32LE(cursor + 42);
    const time = bytes.readUInt16LE(cursor + 12), date = bytes.readUInt16LE(cursor + 14);
    const lastModified = date ? Date.UTC(1980 + (date >> 9), ((date >> 5) & 15) - 1, date & 31, time >> 11, (time >> 5) & 63, (time & 31) * 2) : undefined;
    const name = bytes.subarray(cursor + 46, cursor + 46 + n).toString(flags & 0x800 ? 'utf8' : 'latin1'); cursor += 46 + n + x + c;
    if (name.startsWith('/') || /^[a-z]:/i.test(name) || name.split(/[\\/]/).includes('..') || name.includes('\\')) { result.push({ name, error: 'Unsafe ZIP path rejected' }); continue; }
    if (name.startsWith('__MACOSX/') || name.includes('/__MACOSX/')) continue;
    if (name.endsWith('/')) continue;
    if (!name.toLowerCase().endsWith('.html')) continue;
    if (flags & 1) { result.push({ name, error: 'Encrypted ZIP entries are not supported' }); continue; }
    if (size > MAX_UNPACKED - total) { result.push({ name, error: 'ZIP expanded size exceeds configured limit' }); continue; }
    total += size;
    try {
      if (local + 30 > bytes.length || bytes.readUInt32LE(local) !== 0x04034b50) throw Error('Invalid ZIP local entry');
      const ln = bytes.readUInt16LE(local + 26), lx = bytes.readUInt16LE(local + 28), start = local + 30 + ln + lx, packed = bytes.subarray(start, start + compressed);
      if (start + compressed > bytes.length) throw Error('Truncated ZIP entry');
      const file = method === 0 ? Buffer.from(packed) : method === 8 ? inflateRawSync(packed, { maxOutputLength: MAX_UNPACKED }) : undefined;
      if (!file || file.length !== size || crc32(file) !== crc) throw Error('ZIP entry data or CRC is invalid');
      result.push({ name, bytes: file, lastModified });
    } catch (e: any) { result.push({ name, error: e.message || 'ZIP entry could not be unpacked' }); }
  }
  return result;
}
function crc32(buf: Buffer) { let c = -1; for (const b of buf) { c ^= b; for (let k = 0; k < 8; k++) c = (c >>> 1) ^ (c & 1 ? 0xedb88320 : 0); } return (c ^ -1) >>> 0; }

export class PcfBuilderReplies {
  constructor(private storage: PcfStorage, private exchange: PcfExchange, private realtime: PcfRealtime, private adminPassword?: string) {}
  private dir(projectId: string, setId: string) {
    if (!validUuid(setId)) throw Error('Invalid importSetId');
    return path.join(this.storage.dataDir, 'pcf', projectId, 'imports', setId);
  }
  async preview(projectId: string, form: FormData, authorize = () => {}) {
    const files: Input[] = [], failures: any[] = [], evidence: Input[] = []; let uploadBytes = 0;
    const timestamps = form.getAll('lastModified'); let uploadIndex = 0;
    for (const item of form.getAll('files')) {
      const rawTime = timestamps[uploadIndex++];
      if (!(item instanceof File)) continue;
      const time = typeof rawTime === 'string' && /^\d+$/.test(rawTime) ? Number(rawTime) : 0;
      const lastModified = Number.isSafeInteger(time) ? time : 0;
      const bytes = Buffer.from(await item.arrayBuffer()); uploadBytes += bytes.length;
      if (uploadBytes > MAX_BYTES) throw Object.assign(Error(`Upload exceeds the ${Math.round(MAX_BYTES / MIB)} MB limit. Split the files into smaller imports.`), { status: 413 });
      evidence.push({ name: item.name, bytes, lastModified });
      if (item.name.toLowerCase().endsWith('.zip')) {
        try { for (const entry of zipEntries(bytes)) entry.error ? failures.push({ fileName: entry.name, category: 'unmatched', reason: entry.error }) : entry.bytes && files.push({ name: entry.name, bytes: entry.bytes, lastModified: entry.lastModified ?? lastModified }); }
        catch (e: any) { failures.push({ fileName: item.name, category: 'unmatched', reason: e.message }); }
      } else if (item.name.toLowerCase().endsWith('.html')) files.push({ name: item.name, bytes, lastModified });
    }
    authorize();
    if (files.length + failures.length > MAX_FILES) throw Object.assign(Error(`Upload has ${files.length + failures.length} files; the limit is ${MAX_FILES} per import. Split the files into smaller imports.`), { status: 413 });
    const setId = randomUUID(), root = this.dir(projectId, setId); mkdirSync(root, { recursive: true });
    const evidenceDir = path.join(root, 'evidence'); mkdirSync(evidenceDir, { recursive: true });
    for (const source of evidence) {
      const extension = source.name.toLowerCase().endsWith('.zip') ? '.zip' : source.name.toLowerCase().endsWith('.html') ? '.html' : '.bin';
      writeFileSync(path.join(evidenceDir, randomUUID() + extension), source.bytes, { flag: 'wx' });
    }
    const rows = [...failures];
    const versions = new Map<string, any[]>();
    for (const file of files) {
      const id = randomUUID(), html = file.bytes.toString('utf8'), target = path.join(root, id + '.html');
      writeFileSync(target, file.bytes, { flag: 'wx' });
      try {
        const data = parseHTML(html), exp = data.export;
        if (!exp?.documentId || !exp?.exportId) throw Error('Missing documentId/exportId metadata');
        const rec: any = this.storage.db.prepare('SELECT e.*,d.drawing_no,d.title,d.status AS papc_status,d.current_round AS papc_round FROM pcf_exports e JOIN drawings d ON d.project_id=e.project_id AND d.id=e.drawing_id WHERE e.project_id=? AND e.export_id=?').get(projectId, exp.exportId);
        if (exp.mode !== 'builder') throw Error('Not a Builder reply file');
        if (!rec || rec.document_id !== exp.documentId || rec.document_id !== data.documentId) throw Error('No matching documentId/exportId in this project');
        const preview = this.exchange.preview(projectId, rec.drawing_id, { html });
        // Summary properties come from the authoritative document, not returned Owner metadata.
        const tags = [...new Set<string>(this.storage.load(projectId, rec.drawing_id).data.comments.flatMap((c: any) => c.tags || []))];
        const changed = [...preview.automatic, ...preview.conflicts];
        const replies = new Set(changed.map((item: any) => `${item.commentId}:${item.roundId}`)).size;
        const category = preview.repeatCategory || (preview.reopen ? 'reopen' : preview.conflicts.length ? 'conflict' : preview.ownerTampered && replies ? 'owner-tampered' : replies ? 'clean' : 'unchanged');
        const { replyClientId, replySeq, replyGeneratedAt, contentHash, changed: hasChanges } = preview.version;
        const row = { id, fileName: file.name, drawingId: rec.drawing_id, drawingNo: rec.drawing_no, title: rec.title, tags, exportId: preview.exportId, round: roundToLetters(preview.round), newReplies: replies, newComments: changed.filter((item: any) => item.field === 'new-comment').length, newRounds: changed.filter((item: any) => item.field === 'new-round').length, notImported: preview.ignored.filter((item: any) => item.path.startsWith('comments.') && !item.reason.startsWith('Read-only')).length, automatic: preview.automatic.length, conflicts: preview.conflicts.length, noReply: preview.unanswered.map((x: any) => x.commentNumber).sort((a: number, b: number) => a - b), papcStatus: rec.papc_status, statusNote: preview.reopen ? 'Approval requires review' : replies && !preview.repeated && !preview.previouslyImported && isAwaitedBuilderExport(this.storage, projectId, rec.drawing_id, preview.exportId, rec.papc_status, rec.papc_round) ? 'will change to Reviewing' : `status unchanged (${rec.papc_status})`, category, previewToken: preview.previewToken, ownerTampered: preview.ownerTampered, reason: preview.reopen ? reopenWarning : replyReason[preview.repeatCategory as keyof typeof replyReason] || '', htmlPath: path.basename(target), replyClientId, replySeq, contentHash, original: !hasChanges, time: replyGeneratedAt ?? file.lastModified, lastModified: file.lastModified };
        rows.push(row);
        if (replyClientId && replySeq) {
          const key = preview.exportId + '|' + replyClientId;
          versions.set(key, [...(versions.get(key) || []), row]);
        }
      } catch (e: any) { rows.push({ id, fileName: file.name, category: 'unmatched', reason: e.message || 'Invalid PCF reply', htmlPath: path.basename(target) }); }
    }
    const newest = (a: any, b: any) => b.time - a.time || b.lastModified - a.lastModified;
    for (const group of versions.values()) {
      group.sort((a, b) => b.replySeq - a.replySeq || newest(a, b));
      for (const row of group.slice(1)) {
        if (row.category === 'duplicate') continue;
        Object.assign(row, { category: 'superseded', reason: `Newer file in this upload: ${group[0].fileName}`, statusNote: `status unchanged (${row.papcStatus})` });
      }
    }
    writeManifest(path.join(root, 'manifest.json'), { projectId, setId, createdAt: Date.now(), rows });
    return { importSetId: setId, files: rows };
  }
  getFile(projectId: string, setId: string, fileId: string) {
    const root = this.dir(projectId, setId), manifest = JSON.parse(readFileSync(path.join(root, 'manifest.json'), 'utf8'));
    if (manifest.projectId !== projectId) throw Error('Import set does not belong to this project');
    const row = manifest.rows.find((r: any) => r.id === fileId && r.htmlPath === r.id + '.html');
    if (!row) throw Object.assign(Error('Builder reply not found'), { status: 404 });
    return { html: readFileSync(path.join(root, row.htmlPath), 'utf8'), drawingId: row.drawingId };
  }
  pending(projectId: string) {
    const root = path.join(this.storage.dataDir, 'pcf', projectId, 'imports');
    if (!existsSync(root)) return [];
    // The same reply uploaded again (for example after a lost preview response) is listed once, from the newest upload.
    const sets = readdirSync(root, { withFileTypes: true }).filter(x => x.isDirectory()).flatMap(x => { try {
      const file = path.join(root, x.name, 'manifest.json'), m = JSON.parse(readFileSync(file, 'utf8'));
      return [{ name: x.name, m, at: Number(m.createdAt) || statSync(file).mtimeMs }];
    } catch { return []; } }).sort((a, b) => b.at - a.at);
    const seen = new Set<string>();
    return sets.flatMap(({ name, m }) => { try { return m.rows.filter((r: any) => {
      const key = r.exportId && r.contentHash ? r.exportId + '|' + r.contentHash : '';
      if (key && r.category !== 'superseded') { if (seen.has(key)) return false; seen.add(key); }
      // A reply the user skipped stays skipped; importing the file again brings it back.
      if (!['conflict','owner-tampered','reopen'].includes(r.category)) return false;
      if (r.exportId && r.contentHash && this.exchange.builderRepeat(r.exportId, r)) return false;
      if (r.exportId && !r.contentHash) {
        // Manifests from before reply versioning have no content hash to query.
        const html = this.getFile(projectId, name, r.id).html;
        if (this.exchange.preview(projectId, r.drawingId, { html }).repeated) return false;
      }
      return true;
    }).map((r: any) => ({ ...r, importSetId: name })); } catch { return []; } });
  }
  async apply(projectId: string, setId: string, ids: string[], batchId: string, authorize = () => {}) {
    const file = path.join(this.dir(projectId, setId), 'manifest.json'), manifest = JSON.parse(readFileSync(file, 'utf8'));
    if (manifest.projectId !== projectId || !validUuid(batchId) || !Array.isArray(ids) || ids.length > MAX_FILES) throw Error('Invalid import set, batch ID or file list');
    const results = [];
    for (const id of ids) {
      const row = manifest.rows.find((r: any) => r.id === id);
      if (row?.category === 'applied') { results.push({ id, category: 'applied', applied: row.applied, status: row.result }); continue; }
      if (!row || !['clean','owner-tampered'].includes(row.category)) { results.push({ id, category: row?.category || 'unmatched', reason: row?.reason || 'File is not clean and cannot be applied automatically' }); continue; }
      if (row.htmlPath !== row.id + '.html') { results.push({ id, category: 'failed', reason: 'Invalid stored reply path' }); continue; }
      // An apply cut short by a hub restart left its batch ID on the row. Reusing it lets the exchange receipt
      // finish the remaining steps (drawing status, audit) instead of treating the file as a new import.
      const attempt = validUuid(row.applyingBatchId) ? row.applyingBatchId : batchId;
      const html = readFileSync(path.join(this.dir(projectId, setId), row.id + '.html'), 'utf8'), receiptId = bulkReceipt(attempt, row.id);
      try {
        await this.storage.serial(projectId, row.drawingId, () => {
          authorize();
          const recover = this.exchange.hasBuilderReceipt(projectId, row.drawingId, receiptId);
          const fresh = recover ? null : this.exchange.preview(projectId, row.drawingId, { html });
          if (fresh?.repeatCategory) {
            row.category = fresh.repeatCategory; row.reason = replyReason[row.category as keyof typeof replyReason];
            results.push({ id, category: row.category, reason: row.reason }); return;
          }
          if (fresh?.reopen) {
            Object.assign(row, { category: 'reopen', reason: reopenWarning, statusNote: 'Approval requires review', conflicts: fresh.conflicts.length });
            results.push({ id, category: row.category, reason: row.reason, status: row.statusNote, conflicts: row.conflicts });
            return;
          }
          if (fresh?.conflicts.length) { row.category = 'conflict'; row.conflicts = fresh.conflicts.length; row.previewToken = fresh.previewToken; results.push({ id, category: 'conflict', conflicts: fresh.conflicts.length }); return; }
          if (fresh && !fresh.automatic.length) { row.category = 'unchanged'; results.push({ id, category: 'unchanged' }); return; }
          row.applyingBatchId = attempt; saveRow(file, row);
          const outcome = this.exchange.apply(projectId, row.drawingId, { step: 'apply', html, previewToken: fresh?.previewToken, batchId: attempt, ignoreOwner: true, adminPassword: this.adminPassword }, { clientId: 'builder-import', clientName: `Builder import (${row.exportId})`, ip: '127.0.0.1' }, applied => {
            completeBuilderReplyImport(this.storage, this.realtime, projectId, row.drawingId, applied, 'bulk');
          }, receiptId);
          const info = { exportId: row.exportId, receiptId, batchId: attempt, firstImport: false, ops: [] };
          const audit = builderAudit(this.storage, projectId, row.drawingId, info);
          const status = audit ? String(audit.status).endsWith('-> Reviewing') ? 'Reviewing' : `status ${audit.status}` : `status unchanged (${row.papcStatus})`;
          if (!outcome.replayed && outcome.result.applied.length) {
            const latest = this.storage.load(projectId, row.drawingId);
            this.realtime.changed(projectId + '/' + row.drawingId, { ...outcome.result, rev: latest.rev, data: this.storage.publicData(latest.data) }, outcome.actor);
            this.realtime.projectChanged(projectId, row.drawingId, ['builder-reply', 'status']);
          }
          row.category = 'applied'; row.result = status; row.applied = outcome.result.applied.length; delete row.applyingBatchId;
          results.push({ id, category: 'applied', applied: row.applied, status });
        });
      } catch (e: any) { delete row.applyingBatchId; results.push({ id, category: e.replyCategory || 'failed', reason: e.message || 'Apply failed' }); }
      saveRow(file, row);
    }
    return { results };
  }
  skip(projectId: string, setId: string, id: string) {
    const file = path.join(this.dir(projectId, setId), 'manifest.json'), manifest = JSON.parse(readFileSync(file, 'utf8'));
    if (manifest.projectId !== projectId) throw Error('Import set does not belong to this project');
    const row = manifest.rows.find((r: any) => r.id === id);
    if (!row || !['clean','conflict','owner-tampered','reopen','skipped'].includes(row.category)) throw Error('This reply cannot be skipped');
    row.category = 'skipped'; writeManifest(file, manifest); return { id, category: 'skipped' };
  }
}
