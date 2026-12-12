import { readFileSync } from 'node:fs';
import { stat } from 'node:fs/promises';
import { createHash } from 'node:crypto';
import { parseHTML, PcfStorage } from './pcf-storage.ts';
import { fail, safeId, roundNumber, type PcfData } from './pcf-model.ts';
import { commentsPageSizes, commentsSortKeys, type CommentRound, type CommentsPageQuery, type CommentsPageResponse, type CommentsPageRow, type CommentsSortKey } from '../../types/comments.ts';
import type { CommentSearchField, CommentSearchHit } from '../../types/search.ts';

export type CommentRow = {
  drawingId: string; drawingNo: string; drawingTitle: string; discipline: string; drawingStatus: string;
  commentId: string; number: number; round: number; status: string; tags: string[];
  ownerName: string; ownerDate: string; ownerComment: string; builderReply: string; builderReplyDate: string;
  createdAt: string; updatedAt: string; openDays: number | null; hasImages: boolean;
};
type RoundSummary = Pick<CommentsPageRow, 'firstRound' | 'roundCount'>;
/** Original owner/reply text of each live round with content, latest first; used only for search snippets. */
type RoundText = { round: number; owner: string; reply: string };
type DerivedComment = Omit<CommentRow, 'drawingId' | 'drawingNo' | 'drawingTitle' | 'discipline' | 'drawingStatus' | 'openDays'> & RoundSummary & { search: string; initiators: string[]; roundTexts: RoundText[] };
type Entry = { signature: string; comments: DerivedComment[] };
type SearchRow = CommentRow & RoundSummary & { search: string; initiators: string[]; roundTexts: RoundText[] };
type Snapshot = { signature: string; rows: SearchRow[]; options: Options; expires: number; results: Map<string, CommentsResult> };
/**
 * `shared` (default) reads and fills the Comments register caches. Search over a project the user
 * is not viewing passes `shared: false`: it reuses a cached snapshot or file entry when one is current,
 * but never inserts into or reorders the register LRUs, so it cannot evict other users' hot projects.
 */
export type LoadOptions = { shared?: boolean; signal?: AbortSignal };
const FILE_CACHE_LIMIT = 3000, PROJECT_CACHE_LIMIT = 6, SEARCH_FILE_CACHE_LIMIT = 2000;
const abortError = () => Object.assign(new Error('Search aborted'), { name: 'AbortError' });
type Options = { disciplines: string[]; drawingStatuses: string[]; commentStatuses: string[]; rounds: number[]; tags: string[]; initiators: string[] };
type Coverage = { totalActiveDrawings: number; parsedPcfDrawings: number; missingPcfDrawings: number; unreadablePcfDrawings: number };
type CommentsResult = { comments: CommentRow[]; statistics: ReturnType<typeof commentStatistics>; options: Options; coverage: Coverage; warnings: { drawingId: string; drawingNo: string; message: string }[]; generatedAt: string } | CommentsPageResponse;
const text = (value: unknown) => typeof value === 'string' ? value : '';
const isClosed = (status: string) => status.toLowerCase() === 'closed';
const latestDate = (values: string[]) => values.filter(v => Number.isFinite(Date.parse(v))).sort((a, b) => Date.parse(b) - Date.parse(a))[0] || '';
const collator = new Intl.Collator('en', { numeric: true, sensitivity: 'base' });
const replyPreview = (value: string) => Array.from(value).slice(0, 200).join('');

export function parseCommentsPageQuery(params: URLSearchParams): CommentsPageQuery | undefined {
  if (!params.has('mode')) return;
  const read = (key: string, fallback: string) => {
    const values = params.getAll(key);
    if (values.length > 1) fail('Invalid comments ' + key);
    return values[0] ?? fallback;
  };
  if (read('mode', '') !== 'page') fail('Invalid comments mode');
  const page = read('page', '1'), pageSize = read('pageSize', '25');
  if (!/^[1-9]\d*$/.test(page) || !Number.isSafeInteger(Number(page))) fail('Invalid comments page');
  const size = commentsPageSizes.find(value => String(value) === pageSize);
  if (!size) fail('Invalid comments pageSize');
  const rawSort = read('sort', 'updatedAt');
  const sort = commentsSortKeys.find(value => value === rawSort);
  if (!sort) fail('Invalid comments sort');
  const direction = read('direction', 'desc');
  if (direction !== 'asc' && direction !== 'desc') fail('Invalid comments direction');
  return { page: Number(page), pageSize: size, sort, direction };
}

function sortValue(row: SearchRow, key: CommentsSortKey): string | number | null {
  if (key === 'drawingTitle') return row.drawingTitle.trim() || row.drawingNo.trim() || null;
  if (key === 'tags') return row.tags.join(', ');
  if (key === 'ownerName') return row.firstRound?.ownerName.trim() || null;
  if (key === 'ownerComment' || key === 'builderReply' || key === 'round') return row.firstRound?.[key] ?? null;
  if (key === 'updatedAt') {
    const value = Date.parse(row.updatedAt);
    return Number.isNaN(value) ? null : value;
  }
  return row[key];
}

function pageRow({ drawingId, drawingNo, drawingTitle, discipline, drawingStatus, commentId, number, status, tags, updatedAt, hasImages, firstRound, roundCount }: SearchRow): CommentsPageRow {
  return { drawingId, drawingNo, drawingTitle, discipline, drawingStatus, commentId, number, status, tags, updatedAt, hasImages, firstRound, roundCount };
}

const SNIPPET_LENGTH = 220;
/** Excerpt around the first needle found in `value`, or undefined when none matches. */
export function searchSnippet(value: string, needles: string[]): string | undefined {
  const flat = value.replace(/\s+/g, ' ').trim();
  if (!flat) return;
  const lower = flat.toLocaleLowerCase();
  let at = -1, length = 0;
  for (const needle of needles) {
    const index = lower.indexOf(needle);
    if (index >= 0 && (at < 0 || index < at)) { at = index; length = needle.length; }
  }
  // toLocaleLowerCase can change length for a few scripts; fall back to the start then.
  if (at < 0) return;
  if (lower.length !== flat.length) at = 0;
  if (flat.length <= SNIPPET_LENGTH) return flat;
  const start = Math.max(0, Math.min(at - 60, flat.length - SNIPPET_LENGTH)), end = Math.min(flat.length, Math.max(start + SNIPPET_LENGTH, at + length));
  return (start > 0 ? '…' : '') + flat.slice(start, end) + (end < flat.length ? '…' : '');
}

function searchHit(row: SearchRow, needles: string[]): CommentSearchHit {
  // Every live round, latest first: Owner text before builder replies.
  const candidates: [CommentSearchField, number, string][] = [
    ...row.roundTexts.map(r => ['owner', r.round, r.owner] as [CommentSearchField, number, string]),
    ...row.roundTexts.map(r => ['reply', r.round, r.reply] as [CommentSearchField, number, string]),
  ];
  // Prefer the text that contains the most search terms; earlier candidates win ties.
  let field: CommentSearchField = 'other', snippet = '', best = 0, snippetRound: number | undefined;
  for (const [name, round, value] of candidates) {
    if (!value) continue;
    const lower = value.toLocaleLowerCase(), score = needles.filter(needle => lower.includes(needle)).length;
    if (score <= best) continue;
    const excerpt = searchSnippet(value, needles);
    if (excerpt) { field = name; snippet = excerpt; best = score; snippetRound = round; }
  }
  if (!snippet) {
    const fallback = row.ownerComment.replace(/\s+/g, ' ').trim();
    snippet = fallback.length > SNIPPET_LENGTH ? fallback.slice(0, SNIPPET_LENGTH) + '…' : fallback;
  }
  return {
    drawingId: row.drawingId, drawingNo: row.drawingNo, drawingTitle: row.drawingTitle, discipline: row.discipline,
    commentId: row.commentId, number: row.number, round: row.round, status: row.status, tags: row.tags,
    ownerName: row.ownerName, updatedAt: row.updatedAt, field, snippet, ...(snippetRound === undefined ? {} : { snippetRound }),
  };
}

function readDocument(file: string): PcfData {
  const source = readFileSync(file, 'utf8');
  const data = file.endsWith('.html') ? parseHTML(source) : JSON.parse(source);
  if (data.schemaVersion !== '1.0' || !data.project || !Array.isArray(data.comments) || !Number.isSafeInteger(data.hub?.rev) || data.hub.rev < 1) fail('Invalid stored PCF document');
  return data;
}

function liveRounds(comment: PcfData, tombstones: Set<string>): PcfData[] {
  if (!Array.isArray(comment.rounds)) fail('Invalid stored PCF comment');
  return comment.rounds.filter((round: PcfData) => !tombstones.has(round.id)).sort((a: PcfData, b: PcfData) => b.number - a.number).map((round: PcfData) => {
    if (!Number.isInteger(round.number) || round.number < 1 || typeof round.owner?.text !== 'string' || typeof round.reply?.text !== 'string' || !Array.isArray(round.owner.images) || !Array.isArray(round.reply.images)) fail('Invalid stored PCF round');
    return round;
  });
}

const roundRegistration = (data: PcfData, round?: PcfData) => (data.roundRegister || []).find((row: PcfData) => row.round === round?.number);
const hasContent = (side: PcfData) => Boolean(side.text.trim() || side.images.length);
const ownerDate = (data: PcfData, comment: PcfData, round?: PcfData) => text(roundRegistration(data, round)?.ownerDate) || text(round?.createdAt) || text(comment.createdAt);
const replyDate = (data: PcfData, round: PcfData) => text(roundRegistration(data, round)?.replyDate) || text(data.hub.entities?.['round:' + round.id + ':reply']?.at) || text(round.updatedAt);

function roundDetails(data: PcfData, comment: PcfData, round: PcfData): CommentRound {
  return {
    round: round.number,
    ownerName: text(round.initiator), ownerComment: round.owner.text,
    ownerDate: hasContent(round.owner) ? ownerDate(data, comment, round) : '', ownerHasImages: round.owner.images.length > 0,
    builderName: text(round.responder), builderReply: round.reply.text,
    builderReplyDate: hasContent(round.reply) ? replyDate(data, round) : '', builderHasImages: round.reply.images.length > 0,
  };
}

export function commentStatistics(comments: CommentRow[]) {
  const disciplines = new Map<string, { discipline: string; status: string; count: number }>();
  const rounds = new Map<number, number>(), statuses = new Map<string, number>();
  const drawings = new Map<string, { drawingId: string; drawingNo: string; open: number; closed: number; total: number }>();
  const ageing = ['0–7', '8–14', '15–30', '>30'].map(band => ({ band, count: 0 }));
  let closed = 0, unknownAge = 0;
  for (const row of comments) {
    const key = JSON.stringify([row.discipline, row.status]), group = disciplines.get(key) || { discipline: row.discipline, status: row.status, count: 0 }; group.count++; disciplines.set(key, group);
    rounds.set(row.round, (rounds.get(row.round) || 0) + 1); statuses.set(row.drawingStatus, (statuses.get(row.drawingStatus) || 0) + 1);
    const drawing = drawings.get(row.drawingId) || { drawingId: row.drawingId, drawingNo: row.drawingNo, open: 0, closed: 0, total: 0 }; drawing.total++;
    if (isClosed(row.status)) { closed++; drawing.closed++; } else {
      drawing.open++;
      const age = row.openDays;
      if (age === null || !Number.isFinite(age) || age < 0) unknownAge++;
      else ageing[age <= 7 ? 0 : age <= 14 ? 1 : age <= 30 ? 2 : 3].count++;
    }
    drawings.set(row.drawingId, drawing);
  }
  if (unknownAge) ageing.push({ band: 'Unknown', count: unknownAge });
  return {
    total: comments.length, open: comments.length - closed, closed,
    byDiscipline: [...disciplines.values()].sort((a, b) => a.discipline.localeCompare(b.discipline) || a.status.localeCompare(b.status)),
    byRound: [...rounds].sort(([a], [b]) => a - b).map(([round, count]) => ({ round, count })),
    byDrawingStatus: [...statuses].sort(([a], [b]) => a.localeCompare(b)).map(([drawingStatus, count]) => ({ drawingStatus, count })),
    ageing, topDrawings: [...drawings.values()].sort((a, b) => b.open - a.open || b.closed - a.closed || a.drawingNo.localeCompare(b.drawingNo)).slice(0, 10),
  };
}

// Memory-only projections: never persist HTML bodies or derived text to SQLite or disk.
export class ProjectComments {
  private cache = new Map<string, Entry>();
  private projects = new Map<string, Snapshot>();
  // Files parsed by search over non-current projects; bounded separately from the register cache.
  private searchCache = new Map<string, Entry>();
  private parsedTotal = 0;
  private serialized = new WeakMap<CommentsResult, { body: string; byteLength: number; etag: string }>();
  constructor(readonly storage: PcfStorage) {}

  async query(projectId: string, params = new URLSearchParams(), pageQuery?: CommentsPageQuery, now = Date.now()) {
    const started = performance.now();
    const { all, options, coverage, warnings, snapshot: loaded, parsedFiles, scanned } = await this.load(projectId, now);
    const snapshot = loaded!;
    const keyParams = new URLSearchParams(params);
    for (const key of ['mode', 'page', 'pageSize', 'sort', 'direction']) keyParams.delete(key);
    keyParams.sort();
    const key = JSON.stringify([keyParams.toString(), pageQuery]), cached = snapshot.results.get(key);
    if (cached) {
      if (process.env.PAHUB_COMMENTS_PROFILE === '1') console.info('Comments profile', { parsedFiles, scanMs: +(scanned - started).toFixed(2), queryMs: +(performance.now() - started).toFixed(2), resultHit: true });
      return cached;
    }
    const selections = new Map(['discipline', 'drawingStatus', 'commentStatus', 'round', 'tag', 'initiator'].map(key => [key, params.getAll(key).filter(Boolean)]));
    const values = (key: string) => selections.get(key)!;
    const matches = (key: string, value: string) => !values(key).length || values(key).includes(value);
    const rounds = values('round').map(value => {
      if (!/^(?:[A-Za-z]{1,3}|[1-9]\d{0,3})$/.test(value)) fail('Invalid round filter');
      return roundNumber(value);
    });
    const older = params.get('openOlderThanDays');
    if (older !== null && older !== '' && (!/^\d+$/.test(older) || !Number.isSafeInteger(Number(older)))) fail('Invalid openOlderThanDays filter');
    const q = (params.get('q') || '').trim().toLocaleLowerCase();
    const matched = all.filter(row => matches('discipline', row.discipline) && matches('drawingStatus', row.drawingStatus) && matches('commentStatus', row.status) && (!rounds.length || rounds.includes(row.round)) && (!values('tag').length || values('tag').some(tag => row.tags.includes(tag))) && (!values('initiator').length || values('initiator').some(name => row.initiators.includes(name))) && (!q || row.search.includes(q)) && (!older || row.openDays !== null && row.openDays > Number(older)));
    const meta = { options, coverage, warnings, generatedAt: new Date(now).toISOString() };
    let result: CommentsResult;
    if (pageQuery) {
      const { pageSize, sort, direction } = pageQuery;
      const sorted = matched.map(row => ({ row, value: sortValue(row, sort) })).sort((a, b) => {
        const left = a.value, right = b.value;
        if (left === null && right !== null) return 1;
        if (right === null && left !== null) return -1;
        const order = left === null && right === null ? 0 : typeof left === 'number' && typeof right === 'number' ? left - right : collator.compare(String(left), String(right));
        return order * (direction === 'asc' ? 1 : -1) || collator.compare(a.row.drawingNo, b.row.drawingNo) || a.row.number - b.row.number || a.row.drawingId.localeCompare(b.row.drawingId) || a.row.commentId.localeCompare(b.row.commentId);
      });
      const total = sorted.length, page = Math.min(pageQuery.page, Math.max(1, Math.ceil(total / pageSize)));
      result = { comments: sorted.slice((page - 1) * pageSize, page * pageSize).map(({ row }) => pageRow(row)), pagination: { page, pageSize, total }, ...meta };
    } else {
      const comments = matched.map(({ search: _search, initiators: _initiators, firstRound: _firstRound, roundCount: _roundCount, roundTexts: _roundTexts, ...row }) => row);
      result = { comments, statistics: commentStatistics(comments), ...meta };
    }
    snapshot.results.set(key, result);
    while (snapshot.results.size > 16) snapshot.results.delete(snapshot.results.keys().next().value!);
    if (process.env.PAHUB_COMMENTS_PROFILE === '1') console.info('Comments profile', { parsedFiles, scanMs: +(scanned - started).toFixed(2), queryMs: +(performance.now() - started).toFixed(2), resultHit: false });
    return result;
  }

  /**
   * Global search over one project's live comments. Every whitespace-separated term must
   * appear somewhere in the comment (any round, owner/builder text, names, tags) or its drawing.
   * The caller is responsible for project access checks.
   */
  async search(projectId: string, terms: string[], limit: number, { now = Date.now(), ...load }: LoadOptions & { now?: number } = {}): Promise<{ total: number; results: CommentSearchHit[]; coverage: Coverage }> {
    const { all, coverage } = await this.load(projectId, now, load);
    const needles = terms.map(term => term.toLocaleLowerCase()).filter(Boolean);
    if (!needles.length) return { total: 0, results: [], coverage };
    const matched = all.filter(row => needles.every(needle => row.search.includes(needle)));
    const time = (row: SearchRow) => { const value = Date.parse(row.updatedAt); return Number.isNaN(value) ? -Infinity : value; };
    matched.sort((a, b) => time(b) - time(a) || collator.compare(a.drawingNo, b.drawingNo) || a.number - b.number || a.commentId.localeCompare(b.commentId));
    return { total: matched.length, coverage, results: matched.slice(0, limit).map(row => searchHit(row, needles)) };
  }

  /** Cache sizes and cumulative parse count, for tests and diagnostics. */
  cacheStats() {
    return { projects: [...this.projects.keys()], files: [...this.cache.keys()], searchFiles: this.searchCache.size, parsedTotal: this.parsedTotal };
  }

  private async load(projectId: string, now: number, { shared = true, signal }: LoadOptions = {}) {
    let parsedFiles = 0;
    const checkAbort = () => { if (signal?.aborted) throw abortError(); };
    const p = safeId(projectId), db = this.storage.db;
    if (!db.prepare('SELECT 1 FROM projects WHERE id=?').get(p)) fail('Project not found', 404);
    const drawings = db.prepare('SELECT d.id,d.drawing_no,d.title,d.discipline,d.status,i.rev FROM drawings d LEFT JOIN pcf_index i ON i.project_id=d.project_id AND i.drawing_id=d.id WHERE d.project_id=? AND COALESCE(d._deleted,0)=0 ORDER BY d.drawing_no,d.id').all(p);
    const coverage: Coverage = { totalActiveDrawings: drawings.length, parsedPcfDrawings: 0, missingPcfDrawings: 0, unreadablePcfDrawings: 0 };
    const warnings: { drawingId: string; drawingNo: string; message: string }[] = [];
    const sources: { drawing: typeof drawings[number]; id: string; entry: Entry }[] = [];
    const signatures: string[] = [];
    const live = new Set<string>();
    // Probe authoritative files on every request, without serial existence checks.
    // Limit outstanding filesystem work and keep the SQL drawing order for the signature.
    const probe = async (drawing: typeof drawings[number]) => {
      const id = safeId(drawing.id);
      let file = this.storage.file(p, id);
      try {
        let info;
        try { info = await stat(file, { bigint: true }); }
        catch (error) {
          if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
          file = file.replace(/\.json$/, '.html');
          info = await stat(file, { bigint: true });
        }
        return { drawing, id, file, info };
      } catch (error) {
        return { drawing, id, file, error };
      }
    };
    const probes = [];
    for (let offset = 0; offset < drawings.length; offset += 32) {
      checkAbort();
      probes.push(...await Promise.all(drawings.slice(offset, offset + 32).map(probe)));
    }
    for (const { drawing, id: d, file, info, error } of probes) {
      live.add(file);
      let entry: Entry;
      try {
        if (!info) throw error;
        const signature = [info.mtimeNs, info.ctimeNs, info.size, drawing.rev ?? ''].join(':');
        const prior = [this.cache.get(file), this.searchCache.get(file)].find(item => item?.signature === signature);
        if (prior) entry = prior;
        else {
          // Search over other projects yields between parse batches so it can be aborted and stays fair to other requests.
          if (!shared && parsedFiles && parsedFiles % 64 === 0) { await new Promise(resolve => setImmediate(resolve)); checkAbort(); }
          parsedFiles++; this.parsedTotal++;
          entry = { signature, comments: this.derive(readDocument(file)) };
        }
        if (shared) { this.searchCache.delete(file); this.cache.delete(file); this.cache.set(file, entry); }
        else if (this.cache.get(file) !== entry) { this.searchCache.delete(file); this.searchCache.set(file, entry); }
        signatures.push(JSON.stringify([d, drawing.drawing_no, drawing.title, drawing.discipline, drawing.status, signature]));
      } catch (error: any) {
        if (error?.name === 'AbortError') throw error;
        this.cache.delete(file); this.searchCache.delete(file);
        if (error.code === 'ENOENT') {
          coverage.missingPcfDrawings++;
          signatures.push(JSON.stringify([d, 'missing']));
          continue;
        }
        coverage.unreadablePcfDrawings++;
        signatures.push(JSON.stringify([d, drawing.drawing_no, 'unreadable']));
        // Never expose paths, source fragments or credentials in warnings.
        warnings.push({ drawingId: d, drawingNo: text(drawing.drawing_no), message: 'PCF could not be read or parsed' });
        continue;
      }
      coverage.parsedPcfDrawings++;
      sources.push({ drawing, id: d, entry });
    }
    const scanned = performance.now();
    const signature = signatures.join('|'), priorProject = this.projects.get(p);
    let all: SearchRow[], options: Options, snapshot: Snapshot | undefined;
    if (priorProject?.signature === signature && now < priorProject.expires) {
      all = priorProject.rows; options = priorProject.options; snapshot = priorProject;
      if (shared) { this.projects.delete(p); this.projects.set(p, priorProject); }
    } else {
      all = [];
      let expires = Infinity;
      for (const { drawing, id: d, entry } of sources) for (const item of entry.comments) {
        const start = Date.parse(item.createdAt);
        const openDays = !isClosed(item.status) && Number.isFinite(start) && start <= now ? Math.floor((now - start) / 86400000) : null;
        // Future dates become known at creation time; known ages change at their next whole-day boundary.
        if (!isClosed(item.status) && Number.isFinite(start)) expires = Math.min(expires, openDays === null ? start : start + (openDays + 1) * 86400000);
        all.push({ ...item, drawingId: d, drawingNo: text(drawing.drawing_no), drawingTitle: text(drawing.title), discipline: text(drawing.discipline), drawingStatus: text(drawing.status), openDays, search: [drawing.drawing_no, drawing.title, drawing.discipline, drawing.status, item.search].join('\n').toLocaleLowerCase() });
      }
      const unique = (items: string[]) => [...new Set(items)].sort((a, b) => a.localeCompare(b));
      options = { disciplines: unique(all.map(r => r.discipline)), drawingStatuses: unique(all.map(r => r.drawingStatus)), commentStatuses: unique(all.map(r => r.status)), rounds: [...new Set(all.map(r => r.round))].sort((a, b) => a - b), tags: unique(all.flatMap(r => r.tags)), initiators: unique(all.flatMap(r => r.initiators)) };
      if (shared) {
        snapshot = { signature, rows: all, options, expires, results: new Map() };
        this.projects.delete(p); this.projects.set(p, snapshot);
        while (this.projects.size > PROJECT_CACHE_LIMIT) this.projects.delete(this.projects.keys().next().value!);
      }
    }
    // Drop removed files/drawings and bound cross-project memory use (LRU).
    const projectPath = this.storage.file(p, '').slice(0, -5);
    for (const cache of [this.cache, this.searchCache]) for (const file of cache.keys()) if (file.startsWith(projectPath) && !live.has(file)) cache.delete(file);
    while (this.cache.size > FILE_CACHE_LIMIT) this.cache.delete(this.cache.keys().next().value!);
    while (this.searchCache.size > SEARCH_FILE_CACHE_LIMIT) this.searchCache.delete(this.searchCache.keys().next().value!);
    // `snapshot` is undefined only for a non-shared load that had to rebuild rows.
    return { all, options, coverage, warnings, snapshot, parsedFiles, scanned };
  }

  json(result: CommentsResult) {
    const prior = this.serialized.get(result);
    if (prior) return prior;
    const started = performance.now(), body = JSON.stringify(result);
    const payload = { body, byteLength: Buffer.byteLength(body), etag: '"' + createHash('sha256').update(body).digest('base64url') + '"' };
    this.serialized.set(result, payload);
    if (process.env.PAHUB_COMMENTS_PROFILE === '1') console.info('Comments serialization', { ms: +(performance.now() - started).toFixed(2), bytes: payload.byteLength });
    return payload;
  }

  rounds(projectId: string, drawingId: string, commentId: string): CommentRound[] {
    const p = safeId(projectId), d = safeId(drawingId), c = safeId(commentId);
    if (!this.storage.db.prepare('SELECT 1 FROM drawings WHERE project_id=? AND id=? AND COALESCE(_deleted,0)=0').get(p, d)) fail('Drawing not found', 404);
    let data: PcfData;
    try {
      data = readDocument(this.storage.storedFile(p, d));
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') fail('PCF not found', 404);
      fail('PCF could not be read or parsed', 422);
    }
    const tombstones = new Set<string>((data.hub.tombstones || []).map((t: PcfData) => t.id));
    const comment = data.comments.find((item: PcfData) => item.id === c && !tombstones.has(item.id));
    if (!comment) fail('Comment not found', 404);
    return liveRounds(comment, tombstones).reverse().map(round => roundDetails(data, comment, round));
  }

  private derive(data: PcfData): DerivedComment[] {
    const tombstones = new Set<string>((data.hub.tombstones || []).map((t: PcfData) => t.id));
    const ids = new Set<string>();
    return data.comments.filter((c: PcfData) => !tombstones.has(c.id)).map((c: PcfData) => {
      safeId(c.id);
      if (ids.has(c.id) || typeof c.status !== 'string' || !Number.isFinite(c.number) || c.tags && (!Array.isArray(c.tags) || c.tags.some((t: unknown) => typeof t !== 'string'))) fail('Invalid stored PCF comment');
      ids.add(c.id);
      const rounds = liveRounds(c, tombstones);
      const owner = rounds.find(r => hasContent(r.owner));
      const reply = rounds.find(r => hasContent(r.reply));
      let first = rounds.at(-1);
      for (const round of rounds) if (hasContent(round.owner) || hasContent(round.reply)) first = round;
      const firstRound = first ? roundDetails(data, c, first) : null;
      if (firstRound) firstRound.builderReply = replyPreview(firstRound.builderReply);
      const number = rounds[0]?.number || Number(data.project.currentRound) || 1;
      return {
        commentId: c.id, number: c.number, round: number, status: c.status, tags: c.tags || [],
        ownerName: text(owner?.initiator), ownerDate: ownerDate(data, c, owner),
        ownerComment: text(owner?.owner.text), builderReply: replyPreview(text(reply?.reply.text)),
        builderReplyDate: reply ? replyDate(data, reply) : '',
        updatedAt: latestDate([text(c.updatedAt), ...rounds.map(r => text(r.updatedAt))]) || text(data.updatedAt),
        createdAt: text(c.createdAt),
        hasImages: rounds.some(r => r.owner.images.length || r.reply.images.length),
        search: [c.number, number, c.status, ...(c.tags || []), ...rounds.flatMap(r => [r.owner.text, r.reply.text, r.initiator, r.responder])].join('\n').toLocaleLowerCase(),
        // Everyone who raised an Owner comment in any live round, for the "Raised by" filter.
        initiators: [...new Set(rounds.filter(r => hasContent(r.owner)).map(r => text(r.initiator).trim()).filter(Boolean))],
        firstRound, roundCount: rounds.length,
        roundTexts: rounds.filter(r => r.owner.text.trim() || r.reply.text.trim()).map(r => ({ round: r.number, owner: r.owner.text, reply: r.reply.text })),
      };
    });
  }
}
