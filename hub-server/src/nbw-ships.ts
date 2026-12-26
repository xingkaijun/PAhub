import type { DatabaseSync } from 'node:sqlite';
import type { ScheduleSnapshot, ShipMilestone } from '../../types.ts';
import { NbwRequestError, type NbwClient } from './nbw-client.ts';
import { cleanText } from './nbw-calendar.ts';
import { writeAudit } from './audit.ts';
import { fail } from './pcf-model.ts';

type LinkedShip = ShipMilestone & { nbwShipId: string };
const MANUAL_FIELDS = ['hullNumber', 'steelCutting', 'keelLaying', 'launching', 'seaTrial', 'delivery', 'contractDelivery'] as const;
const CANDIDATE_TTL_MS = 600000;
/** Opening Config and the Activity Report together must not fan out to NB Workbench twice. */
export const SHIP_SCHEDULE_CACHE_MS = 30000;
const MAX_REVALIDATIONS = 20;

const normalize = (hull: string) => hull.replace(/\s+/g, '').toUpperCase().replace(/^H-?/, '');
// Identifiers are used as upstream query keys: never rewrite them, reject control characters.
const strictText = (input: unknown, max: number): input is string =>
  typeof input === 'string' && !!input.trim() && input.length <= max && !/[\x00-\x1f\x7f]/.test(input);

/** Malformed upstream payload, as opposed to NB Workbench being unreachable. */
class InvalidSchedule extends Error {}

function date(value: unknown, optional = false): string | null {
  if (optional && value === '') return '';
  if (typeof value !== 'string' || !/^\d{4}-\d\d-\d\d$/.test(value)) return null;
  const time = Date.parse(value + 'T00:00:00Z');
  if (!Number.isFinite(time) || new Date(time).toISOString().slice(0, 10) !== value) return null;
  return value;
}

function readShip(row: any): LinkedShip | null {
  if (!row || typeof row !== 'object' || !strictText(row.shipId, 200)) return null;
  const hullNumber = cleanText(row.hullNumber, 100);
  const steelCutting = date(row.startDate), keelLaying = date(row.dockInDate), launching = date(row.dockOutDate);
  const seaTrial = date(row.trialDate, true), delivery = date(row.deliveryDate), contractDelivery = date(row.contractDeliveryDate, true);
  if (!hullNumber || !normalize(hullNumber) || steelCutting === null || keelLaying === null || launching === null ||
      seaTrial === null || delivery === null || contractDelivery === null) return null;
  if (steelCutting > keelLaying || keelLaying > launching || launching > delivery ||
      (seaTrial && (seaTrial < launching || seaTrial > delivery))) return null;
  return { nbwShipId: row.shipId, hullNumber, steelCutting, keelLaying, launching, seaTrial, delivery, contractDelivery };
}

/**
 * Validate the ship-schedules response. A malformed envelope is rejected; a single bad
 * row (control characters in its ID, impossible dates) is skipped and counted, so one
 * row can never turn a whole search into a 502.
 */
function schedules(input: unknown, log: (message: string) => void, context: string): { ships: LinkedShip[]; skipped: number } {
  if (!input || typeof input !== 'object' || !('ships' in input) || !Array.isArray(input.ships) || input.ships.length > 5000)
    throw new InvalidSchedule('Invalid schedule response');
  const seen = new Set<string>();
  const ships: LinkedShip[] = [];
  const skipped: number[] = [];
  input.ships.forEach((row: unknown, index: number) => {
    const ship = readShip(row);
    if (!ship || seen.has(ship.nbwShipId)) { skipped.push(index); return; }
    seen.add(ship.nbwShipId);
    ships.push(ship);
  });
  if (skipped.length) log(`[nbw] ${context}: skipped ${skipped.length} invalid ship row(s) at index ${skipped.slice(0, 20).join(', ')}`);
  return { ships, skipped: skipped.length };
}

function links(summary: any): LinkedShip[] {
  if (summary == null || summary.ships === undefined) return [];
  if (!Array.isArray(summary.ships)) fail('Invalid project ships');
  const linked: LinkedShip[] = [];
  const seen = new Set<string>();
  for (const row of summary.ships) {
    if (row?.nbwShipId === undefined) continue;
    if (!strictText(row.nbwShipId, 200) || !strictText(row.hullNumber, 100) || seen.has(row.nbwShipId)) fail('Invalid or duplicate ship link');
    seen.add(row.nbwShipId);
    linked.push(row);
  }
  return linked;
}

function candidateKey(project: string, actor: string, id: string) { return JSON.stringify([project, actor, id]); }

/** Upstream could not be reached (as opposed to answering with bad data for one ship). */
function isOutage(error: unknown) {
  if (error instanceof InvalidSchedule) return false;
  return !(error instanceof NbwRequestError) || error.kind !== 'invalid';
}

function describe(error: unknown) {
  return error instanceof Error ? error.message : String(error);
}

export type LinkFailure = 'unavailable' | 'not_found' | 'mismatch';

export interface ShipLinkWarning { nbwShipId: string; hullNumber: string; reason: LinkFailure | 'locked'; message: string }

function warning(row: LinkedShip, reason: ShipLinkWarning['reason']): ShipLinkWarning {
  const hull = row.hullNumber || row.nbwShipId;
  const message = reason === 'unavailable'
    ? `NB Workbench is unavailable, so ship ${hull} was not linked. Its local dates were kept; link it again later.`
    : reason === 'not_found'
      ? `NB Workbench no longer has a ship with hull ${hull}, so it was not linked. Its local dates were kept.`
      : reason === 'locked'
        ? `Ship ${hull} is linked to NB Workbench; its dates and hull number were not changed. Unlink it first to edit them.`
        : `Ship ${hull} was not linked: search NB Workbench again and select the ship. Its local dates were kept.`;
  return { nbwShipId: row.nbwShipId, hullNumber: row.hullNumber, reason, message };
}

export class NbwShips {
  private candidates = new Map<string, { ship: LinkedShip; at: number }>();
  private pending = new Map<string, Promise<ScheduleSnapshot[]>>();
  private cache = new Map<string, { at: number; key: string; result: ScheduleSnapshot[] }>();

  constructor(private db: DatabaseSync, private client: NbwClient,
    private readonly options: { now?: () => number; log?: (message: string) => void; cacheMs?: number } = {}) {
    db.exec(`CREATE TABLE IF NOT EXISTS nbw_ship_snapshots (
      project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
      ship_id TEXT NOT NULL, payload TEXT NOT NULL, synced_at TEXT NOT NULL,
      missing INTEGER NOT NULL DEFAULT 0,
      PRIMARY KEY(project_id,ship_id))`);
    // Databases created before confirmed deletions were stored lack this column.
    const columns = db.prepare('PRAGMA table_info(nbw_ship_snapshots)').all().map(row => String(row.name));
    if (!columns.includes('missing')) db.exec('ALTER TABLE nbw_ship_snapshots ADD COLUMN missing INTEGER NOT NULL DEFAULT 0');
  }

  private now() { return (this.options.now ?? Date.now)(); }
  private log(message: string) { (this.options.log ?? (m => console.warn(m)))(message); }

  private bound(project: string) {
    const value = this.db.prepare("SELECT setting_value FROM project_settings WHERE project_id=? AND setting_key='projectSummary'").get(project);
    return links(value ? JSON.parse(String(value.setting_value)) : null);
  }

  private remember(project: string, actor: string, ship: LinkedShip, at: number) {
    if (this.candidates.size >= 5000) this.candidates.delete(this.candidates.keys().next().value!);
    this.candidates.set(candidateKey(project, actor, ship.nbwShipId), { ship, at });
  }

  private candidate(project: string, actor: string, row: LinkedShip) {
    const match = this.candidates.get(candidateKey(project, actor, row.nbwShipId));
    return match && this.now() - match.at < CANDIDATE_TTL_MS && normalize(match.ship.hullNumber) === normalize(row.hullNumber) ? match : undefined;
  }

  /** Search NB Workbench by hull; only ships distinguishable from every other result may be linked. */
  private async lookup(hull: string) {
    const { ships, skipped } = schedules(await this.client.schedules({ hull }), m => this.log(m), `search ${JSON.stringify(normalize(hull))}`);
    if (ships.some(s => normalize(s.hullNumber) !== normalize(hull))) throw new InvalidSchedule('Unexpected hull');
    const signature = ({ nbwShipId: _, hullNumber, ...fields }: LinkedShip) => JSON.stringify([normalize(hullNumber), fields]);
    const counts = new Map<string, number>();
    for (const ship of ships) counts.set(signature(ship), (counts.get(signature(ship)) || 0) + 1);
    return { ships, skipped, distinct: ships.filter(ship => counts.get(signature(ship)) === 1) };
  }

  async search(project: string, actor: string, hull: string) {
    if (!strictText(hull, 100) || !normalize(hull)) fail('Enter a hull number');
    const { ships, distinct } = await this.lookup(hull);
    const at = this.now();
    for (const [key, item] of this.candidates) {
      if (at - item.at >= CANDIDATE_TTL_MS || (normalize(item.ship.hullNumber) === normalize(hull) &&
          key === candidateKey(project, actor, item.ship.nbwShipId))) this.candidates.delete(key);
    }
    // A candidate shown to this editor may be linked directly while it is fresh.
    for (const ship of distinct) this.remember(project, actor, ship, at);
    return ships;
  }

  /**
   * Before the save transaction: for any new link whose search result is no longer held
   * (older than 10 minutes, or the hub restarted), repeat the same hull search against
   * NB Workbench. Returns why a link could not be confirmed; checkChanges then keeps that
   * row unlinked instead of failing the whole save.
   */
  async prepareLinks(project: string, actor: string, summary: unknown): Promise<Map<string, LinkFailure>> {
    const failures = new Map<string, LinkFailure>();
    let rows: LinkedShip[];
    try { rows = links(summary); } catch { return failures; }
    const bound = new Set(this.bound(project).map(ship => ship.nbwShipId));
    const byHull = new Map<string, LinkedShip[]>();
    for (const row of rows) {
      if (bound.has(row.nbwShipId) || this.candidate(project, actor, row)) continue;
      const hull = normalize(row.hullNumber);
      byHull.set(hull, [...(byHull.get(hull) || []), row]);
    }
    let outage = false, lookups = 0;
    for (const group of byHull.values()) {
      if (outage || !normalize(group[0].hullNumber) || lookups++ >= MAX_REVALIDATIONS) {
        for (const row of group) failures.set(row.nbwShipId, outage ? 'unavailable' : 'mismatch');
        continue;
      }
      try {
        const { ships, skipped, distinct } = await this.lookup(group[0].hullNumber);
        const at = this.now();
        for (const row of group) {
          const ship = distinct.find(item => item.nbwShipId === row.nbwShipId);
          if (ship) this.remember(project, actor, ship, at);
          else failures.set(row.nbwShipId, !ships.length && !skipped ? 'not_found' : 'mismatch');
        }
      } catch (error) {
        const down = isOutage(error);
        if (down) {
          outage = true;
          this.log(`[nbw] could not confirm ship link for hull ${JSON.stringify(group[0].hullNumber)}: ${describe(error)}`);
        }
        for (const row of group) failures.set(row.nbwShipId, down ? 'unavailable' : 'mismatch');
      }
    }
    return failures;
  }

  private store(project: string, ship: LinkedShip, syncedAt: string) {
    this.db.prepare(`INSERT INTO nbw_ship_snapshots(project_id,ship_id,payload,synced_at,missing) VALUES(?,?,?,?,0)
      ON CONFLICT(project_id,ship_id) DO UPDATE SET payload=excluded.payload,synced_at=excluded.synced_at,missing=0`)
      .run(project, ship.nbwShipId, JSON.stringify(ship), syncedAt);
  }

  /** Persist NB Workbench's confirmed deletion until a valid same-ID schedule or unlink clears it. */
  private markMissing(project: string, shipId: string, confirmedAt: string) {
    this.db.prepare(`INSERT INTO nbw_ship_snapshots(project_id,ship_id,payload,synced_at,missing) VALUES(?,?,?,?,1)
      ON CONFLICT(project_id,ship_id) DO UPDATE SET missing=1`).run(project, shipId, 'null', confirmedAt);
  }

  /**
   * Called after conflict checks, inside the same synchronous transaction as projectSummary.
   * A link that cannot be confirmed is removed from `summary` (the row keeps its local
   * dates) and reported, so it never fails the drawings saved in the same request.
   */
  checkChanges(project: string, actor: string, summary: any, hasBase: boolean, failures: ReadonlyMap<string, LinkFailure> = new Map()): ShipLinkWarning[] {
    const before = this.bound(project), after = links(summary);
    if (!before.length && !after.length) return [];
    if (!hasBase) fail('Reload this project before changing linked ships', 409);
    const warnings: ShipLinkWarning[] = [];
    let changed = false;
    for (const row of after) {
      const id = row.nbwShipId, existing = before.find(s => s.nbwShipId === id);
      if (existing) {
        // Linked rows are read-only in the UI; a stale client's manual edits are ignored, not fatal.
        if (MANUAL_FIELDS.some(key => existing[key] !== row[key])) {
          for (const key of MANUAL_FIELDS) {
            if (existing[key] === undefined) delete row[key];
            else row[key] = existing[key];
          }
          warnings.push(warning(row, 'locked'));
        }
        continue;
      }
      const match = this.candidate(project, actor, row);
      if (!match) {
        warnings.push(warning(row, failures.get(id) ?? 'mismatch'));
        delete (row as ShipMilestone).nbwShipId;
        continue;
      }
      this.store(project, match.ship, new Date(match.at).toISOString());
      writeAudit(this.db, { table: 'project_settings', projectId: project, action: 'NBW_SHIP_LINK', rowId: id, detail: { hull: row.hullNumber } });
      changed = true;
    }
    for (const row of before) if (!after.some(s => s.nbwShipId === row.nbwShipId)) {
      this.db.prepare('DELETE FROM nbw_ship_snapshots WHERE project_id=? AND ship_id=?').run(project, row.nbwShipId);
      writeAudit(this.db, { table: 'project_settings', projectId: project, action: 'NBW_SHIP_UNLINK', rowId: row.nbwShipId, detail: { hull: row.hullNumber } });
      changed = true;
    }
    if (changed) this.cache.delete(project);
    return warnings;
  }

  refresh(project: string): Promise<ScheduleSnapshot[]> {
    const key = this.bound(project).map(ship => ship.nbwShipId).join('\n');
    const cached = this.cache.get(project);
    if (cached && cached.key === key && this.now() - cached.at < (this.options.cacheMs ?? SHIP_SCHEDULE_CACHE_MS))
      return Promise.resolve(structuredClone(cached.result));
    let request = this.pending.get(project);
    if (!request) {
      request = this.read(project).then(result => {
        this.cache.set(project, { at: this.now(), key: result.map(item => item.nbwShipId).join('\n'), result: structuredClone(result) });
        return result;
      }).finally(() => this.pending.delete(project));
      this.pending.set(project, request);
    }
    return request.then(result => structuredClone(result));
  }

  private async read(project: string): Promise<ScheduleSnapshot[]> {
    const ids = this.bound(project).map(ship => ship.nbwShipId);
    const fresh = new Map<string, LinkedShip>();
    const missing = new Set<string>();
    let outage: string | null = null;
    // Limit concurrent upstream requests even when a project contains many ships.
    let cursor = 0;
    const worker = async () => {
      // After the first outage (timeout, network, token) the remaining ships use their snapshots.
      while (cursor < ids.length && outage === null) {
        const shipId = ids[cursor++];
        try {
          const { ships, skipped } = schedules(await this.client.schedules({ shipId }), m => this.log(m), `refresh ${shipId}`);
          const found = ships.find(ship => ship.nbwShipId === shipId);
          if (found && ships.length === 1) fresh.set(shipId, found);
          // An empty answer is NB Workbench saying the ship is gone; skipped rows are bad data, not absence.
          else if (!ships.length && !skipped) missing.add(shipId);
        } catch (error) {
          if (isOutage(error)) outage ??= describe(error);
          else this.log(`[nbw] ship ${shipId}: ${describe(error)}`);
        }
      }
    };
    await Promise.all(Array.from({ length: Math.min(4, ids.length) }, worker));
    if (outage !== null) this.log(`[nbw] ship schedule refresh for ${project} stopped early, serving cached dates: ${outage}`);
    // Re-read after I/O: a concurrent unlink must not leak or resurrect a snapshot.
    return this.bound(project).map(({ nbwShipId }): ScheduleSnapshot => {
      const ship = fresh.get(nbwShipId);
      if (ship) {
        const syncedAt = new Date(this.now()).toISOString();
        this.store(project, ship, syncedAt);
        return { nbwShipId, ship, syncedAt, stale: false, status: 'ok' };
      }
      const saved = this.db.prepare('SELECT payload,synced_at,missing FROM nbw_ship_snapshots WHERE project_id=? AND ship_id=?').get(project, nbwShipId);
      if (missing.has(nbwShipId)) this.markMissing(project, nbwShipId, new Date(this.now()).toISOString());
      const deleted = missing.has(nbwShipId) || Boolean(saved?.missing);
      const cachedShip = saved ? JSON.parse(String(saved.payload)) : null;
      // A confirmed deletion without a prior successful snapshot has no last-synced time to report.
      return { nbwShipId, ship: cachedShip, syncedAt: saved && cachedShip ? String(saved.synced_at) : null,
        stale: true, status: deleted ? 'not_found' : 'stale' };
    });
  }
}
