import type { DatabaseSync } from 'node:sqlite';
import type { CompanyCalendar } from '../../types.ts';

const MAX_ENTRIES = 2000;
const MAX_ID_LENGTH = 200;
const MAX_NAME_LENGTH = 200;
const DATE_KEY = /^\d{4}-\d{2}-\d{2}$/;
const CONTROL_CHARACTERS = /[\x00-\x1f\x7f]/;
const TABLE = 'nbw_calendar_snapshot';

type CalendarHoliday = CompanyCalendar['holidays'][number];
type CalendarWorkingDay = CompanyCalendar['workingDays'][number];

function invalidCalendar(): never {
  throw new Error('Invalid company calendar');
}

function record(value: unknown): Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) invalidCalendar();
  return value as Record<string, unknown>;
}

function text(value: unknown, maxLength: number): value is string {
  return typeof value === 'string' && value.trim().length > 0 && value.length <= maxLength &&
    !CONTROL_CHARACTERS.test(value);
}

function calendarDate(value: unknown): string {
  if (typeof value !== 'string' || !DATE_KEY.test(value)) invalidCalendar();
  const [year, month, day] = value.split('-').map(Number);
  const parsed = new Date(0);
  parsed.setUTCFullYear(year, month - 1, day);
  if (parsed.getUTCFullYear() !== year || parsed.getUTCMonth() !== month - 1 || parsed.getUTCDate() !== day)
    invalidCalendar();
  return value;
}

function readHoliday(value: unknown, ids: Set<string>): CalendarHoliday {
  const row = record(value);
  if (!text(row.id, MAX_ID_LENGTH) || ids.has(row.id) || !text(row.name, MAX_NAME_LENGTH)) invalidCalendar();
  const startDate = calendarDate(row.startDate);
  const endDate = calendarDate(row.endDate);
  if (startDate > endDate) invalidCalendar();
  ids.add(row.id);
  return { id: row.id, name: row.name, startDate, endDate };
}

function readWorkingDay(value: unknown, ids: Set<string>): CalendarWorkingDay {
  const row = record(value);
  if (!text(row.id, MAX_ID_LENGTH) || ids.has(row.id) || !text(row.name, MAX_NAME_LENGTH)) invalidCalendar();
  ids.add(row.id);
  return { id: row.id, name: row.name, date: calendarDate(row.date) };
}

/** Validate and copy the NB Workbench work-calendar response. */
export function readCalendar(value: unknown): CompanyCalendar {
  const input = record(value);
  const revision = input.revision;
  if (typeof revision !== 'number' || !Number.isSafeInteger(revision) || revision < 0) invalidCalendar();
  if (!Array.isArray(input.holidays) || input.holidays.length > MAX_ENTRIES ||
      !Array.isArray(input.workingDays) || input.workingDays.length > MAX_ENTRIES) invalidCalendar();

  const holidayIds = new Set<string>();
  const holidays = input.holidays.map(row => readHoliday(row, holidayIds));
  const workingIds = new Set<string>();
  const workingDays = input.workingDays.map(row => readWorkingDay(row, workingIds));
  return { revision, holidays, workingDays, syncedAt: null, stale: false };
}

function emptyCalendar(): CompanyCalendar {
  return { revision: null, holidays: [], workingDays: [], syncedAt: null, stale: true };
}

function copyCalendar(value: CompanyCalendar): CompanyCalendar {
  return {
    revision: value.revision,
    holidays: value.holidays.map(row => ({ ...row })),
    workingDays: value.workingDays.map(row => ({ ...row })),
    syncedAt: value.syncedAt,
    stale: value.stale,
  };
}

export class NbwCalendar {
  private snapshot: CompanyCalendar;
  private pending: Promise<CompanyCalendar> | null = null;

  constructor(private readonly db: DatabaseSync, private readonly load: () => Promise<unknown>) {
    db.exec(`CREATE TABLE IF NOT EXISTS ${TABLE} (
      id INTEGER PRIMARY KEY CHECK (id = 1),
      payload TEXT NOT NULL,
      synced_at TEXT,
      stale INTEGER NOT NULL DEFAULT 0 CHECK (stale IN (0, 1))
    )`);
    this.snapshot = this.readSnapshot() ?? emptyCalendar();
  }

  current(): CompanyCalendar {
    return copyCalendar(this.snapshot);
  }

  refresh(): Promise<CompanyCalendar> {
    if (this.pending) return this.pending;
    const request = this.refreshOnce();
    this.pending = request;
    void request.then(
      () => { if (this.pending === request) this.pending = null; },
      () => { if (this.pending === request) this.pending = null; },
    );
    return request;
  }

  private async refreshOnce(): Promise<CompanyCalendar> {
    try {
      const parsed = readCalendar(await this.load());
      const fresh: CompanyCalendar = { ...parsed, syncedAt: new Date().toISOString(), stale: false };
      this.persist(fresh);
      this.snapshot = fresh;
      return copyCalendar(fresh);
    } catch {
      return this.markStale();
    }
  }

  private readSnapshot(): CompanyCalendar | null {
    try {
      const row = this.db.prepare(`SELECT payload,synced_at,stale FROM ${TABLE} WHERE id=1`).get();
      if (!row) return null;
      const parsed = readCalendar(JSON.parse(String(row.payload)));
      return {
        ...parsed,
        syncedAt: row.synced_at == null ? null : String(row.synced_at),
        stale: Number(row.stale) !== 0,
      };
    } catch {
      return null;
    }
  }

  private persist(calendar: CompanyCalendar): void {
    const payload = JSON.stringify({
      revision: calendar.revision,
      holidays: calendar.holidays,
      workingDays: calendar.workingDays,
    });
    this.db.prepare(`INSERT INTO ${TABLE}(id,payload,synced_at,stale) VALUES(1,?,?,0)
      ON CONFLICT(id) DO UPDATE SET payload=excluded.payload,synced_at=excluded.synced_at,stale=0`)
      .run(payload, calendar.syncedAt);
  }

  private markStale(): CompanyCalendar {
    if (this.snapshot.syncedAt === null && this.snapshot.revision === null &&
        !this.snapshot.holidays.length && !this.snapshot.workingDays.length) {
      this.snapshot = emptyCalendar();
      return copyCalendar(this.snapshot);
    }
    this.snapshot = { ...this.snapshot, stale: true };
    try {
      this.db.prepare(`UPDATE ${TABLE} SET stale=1 WHERE id=1`).run();
    } catch {
      // The in-memory last successful snapshot still remains available as stale.
    }
    return copyCalendar(this.snapshot);
  }
}
