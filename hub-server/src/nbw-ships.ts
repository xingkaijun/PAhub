import type { DatabaseSync } from 'node:sqlite';
import type { ScheduleSnapshot, ShipMilestone } from '../../types.ts';
import type { NbwClient } from './nbw-client.ts';
import { writeAudit } from './audit.ts';
import { fail } from './pcf-model.ts';

type LinkedShip = ShipMilestone & { nbwShipId: string };
const normalize = (hull: string) => hull.replace(/\s+/g, '').toUpperCase().replace(/^H-?/, '');
const text = (input: unknown, max: number): input is string =>
  typeof input === 'string' && !!input.trim() && input.length <= max && !/[\x00-\x1f\x7f]/.test(input);

function date(value: unknown, optional = false): string {
  if (optional && value === '') return '';
  if (typeof value !== 'string' || !/^\d{4}-\d\d-\d\d$/.test(value) || new Date(value).toISOString().slice(0, 10) !== value)
    throw new Error('Invalid schedule date');
  return value;
}

function schedules(input: unknown): LinkedShip[] {
  if (!input || typeof input !== 'object' || !('ships' in input) || !Array.isArray(input.ships) || input.ships.length > 5000)
    throw new Error('Invalid schedule response');
  const seen = new Set<string>();
  return input.ships.map(row => {
    if (!row || !text(row.shipId, 200) || !text(row.hullNumber, 100) || seen.has(row.shipId)) throw new Error('Invalid ship');
    seen.add(row.shipId);
    const steelCutting = date(row.startDate), keelLaying = date(row.dockInDate), launching = date(row.dockOutDate);
    const seaTrial = date(row.trialDate, true), delivery = date(row.deliveryDate);
    if (steelCutting > keelLaying || keelLaying > launching || launching > delivery ||
        (seaTrial && (seaTrial < launching || seaTrial > delivery))) throw new Error('Invalid schedule order');
    return { nbwShipId: row.shipId, hullNumber: row.hullNumber, steelCutting, keelLaying, launching,
      seaTrial, delivery, contractDelivery: date(row.contractDeliveryDate, true) };
  });
}

function links(summary: any): LinkedShip[] {
  if (summary == null || summary.ships === undefined) return [];
  if (!Array.isArray(summary.ships)) fail('Invalid project ships');
  const linked: LinkedShip[] = [];
  const seen = new Set<string>();
  for (const row of summary.ships) {
    if (row?.nbwShipId === undefined) continue;
    if (!text(row.nbwShipId, 200) || !text(row.hullNumber, 100) || seen.has(row.nbwShipId)) fail('Invalid or duplicate ship link');
    seen.add(row.nbwShipId);
    linked.push(row);
  }
  return linked;
}

function candidateKey(project: string, actor: string, id: string) { return JSON.stringify([project, actor, id]); }

export class NbwShips {
  private candidates = new Map<string, { ship: LinkedShip; at: number }>();
  private pending = new Map<string, Promise<ScheduleSnapshot[]>>();

  constructor(private db: DatabaseSync, private client: NbwClient) {
    db.exec(`CREATE TABLE IF NOT EXISTS nbw_ship_snapshots (
      project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
      ship_id TEXT NOT NULL, payload TEXT NOT NULL, synced_at TEXT NOT NULL,
      PRIMARY KEY(project_id,ship_id))`);
  }

  private bound(project: string) {
    const value = this.db.prepare("SELECT setting_value FROM project_settings WHERE project_id=? AND setting_key='projectSummary'").get(project);
    return links(value ? JSON.parse(String(value.setting_value)) : null);
  }

  async search(project: string, actor: string, hull: string) {
    if (!text(hull, 100) || !normalize(hull)) fail('Enter a hull number');
    const ships = schedules(await this.client.schedules({ hull }));
    if (ships.some(s => normalize(s.hullNumber) !== normalize(hull))) throw new Error('Unexpected hull');
    const signature = ({ nbwShipId: _, hullNumber, ...fields }: LinkedShip) => JSON.stringify([normalize(hullNumber), fields]);
    const counts = new Map<string, number>();
    for (const ship of ships) counts.set(signature(ship), (counts.get(signature(ship)) || 0) + 1);
    const at = Date.now();
    for (const [key, item] of this.candidates) {
      if (at - item.at >= 600000 || (normalize(item.ship.hullNumber) === normalize(hull) &&
          key === candidateKey(project, actor, item.ship.nbwShipId))) this.candidates.delete(key);
    }
    // Only a candidate actually shown to this editor may become a new binding.
    for (const ship of ships) if (counts.get(signature(ship)) === 1) {
      if (this.candidates.size >= 5000) this.candidates.delete(this.candidates.keys().next().value!);
      this.candidates.set(candidateKey(project, actor, ship.nbwShipId), { ship, at });
    }
    return ships;
  }

  private store(project: string, ship: LinkedShip, syncedAt: string) {
    this.db.prepare(`INSERT INTO nbw_ship_snapshots VALUES(?,?,?,?) ON CONFLICT(project_id,ship_id)
      DO UPDATE SET payload=excluded.payload,synced_at=excluded.synced_at`).run(project, ship.nbwShipId, JSON.stringify(ship), syncedAt);
  }

  /** Called after conflict checks, inside the same synchronous transaction as projectSummary. */
  checkChanges(project: string, actor: string, summary: unknown, hasBase: boolean) {
    const before = this.bound(project), after = links(summary);
    if (!before.length && !after.length) return;
    if (!hasBase) fail('Reload this project before changing linked ships', 409);
    for (const row of after) {
      const id = row.nbwShipId, existing = before.find(s => s.nbwShipId === id);
      if (existing) {
        if (['hullNumber', 'steelCutting', 'keelLaying', 'launching', 'seaTrial', 'delivery', 'contractDelivery']
          .some(key => existing[key as keyof LinkedShip] !== row[key as keyof LinkedShip])) fail('Unlink before changing manual dates or the hull number');
        continue;
      }
      const match = this.candidates.get(candidateKey(project, actor, id));
      if (!match || Date.now() - match.at >= 600000 || normalize(match.ship.hullNumber) !== normalize(row.hullNumber))
        fail('Search again and select a distinct ship before linking', 422);
      this.store(project, match.ship, new Date(match.at).toISOString());
      writeAudit(this.db, { table: 'project_settings', projectId: project, action: 'NBW_SHIP_LINK', rowId: id, detail: { hull: row.hullNumber } });
    }
    for (const row of before) if (!after.some(s => s.nbwShipId === row.nbwShipId)) {
      this.db.prepare('DELETE FROM nbw_ship_snapshots WHERE project_id=? AND ship_id=?').run(project, row.nbwShipId);
      writeAudit(this.db, { table: 'project_settings', projectId: project, action: 'NBW_SHIP_UNLINK', rowId: row.nbwShipId, detail: { hull: row.hullNumber } });
    }
  }

  refresh(project: string): Promise<ScheduleSnapshot[]> {
    let request = this.pending.get(project);
    if (!request) {
      request = this.read(project).finally(() => this.pending.delete(project));
      this.pending.set(project, request);
    }
    return request;
  }

  private async read(project: string) {
    const ids = this.bound(project).map(ship => ship.nbwShipId);
    const fresh = new Map<string, LinkedShip>();
    // Limit concurrent upstream requests even when a project contains many ships.
    let cursor = 0;
    const worker = async () => {
      while (cursor < ids.length) {
        const shipId = ids[cursor++];
        try {
          const found = schedules(await this.client.schedules({ shipId }));
          if (found.length === 1 && found[0].nbwShipId === shipId) fresh.set(shipId, found[0]);
        } catch { /* Keep the last known good dates for this ship only. */ }
      }
    };
    await Promise.all(Array.from({ length: Math.min(4, ids.length) }, worker));
    // Re-read after I/O: a concurrent unlink must not leak or resurrect a snapshot.
    return this.bound(project).map(({ nbwShipId }) => {
      const ship = fresh.get(nbwShipId);
      if (ship) {
        const syncedAt = new Date().toISOString();
        this.store(project, ship, syncedAt);
        return { nbwShipId, ship, syncedAt, stale: false };
      }
      const saved = this.db.prepare('SELECT payload,synced_at FROM nbw_ship_snapshots WHERE project_id=? AND ship_id=?').get(project, nbwShipId);
      return { nbwShipId, ship: saved ? JSON.parse(String(saved.payload)) : null, syncedAt: saved ? String(saved.synced_at) : null, stale: true };
    });
  }
}
