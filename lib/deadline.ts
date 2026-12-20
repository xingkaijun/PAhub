// Shared by the browser and the hub server. This module must not import Node-only APIs.
import type { CompanyCalendar } from '../types';

export const PROJECT_TIME_ZONE = 'Asia/Shanghai';

type DateInput = Date | string | number;

const DAY_KEY = /^(\d{4})-(\d{2})-(\d{2})$/;

function toDate(value: DateInput): Date {
  const date = value instanceof Date ? new Date(value.getTime()) : new Date(value);
  if (Number.isNaN(date.getTime())) throw new RangeError('Invalid date');
  return date;
}

const zoneFormatters = new Map<string, Intl.DateTimeFormat>();

function zonedParts(date: Date, timeZone: string) {
  let formatter = zoneFormatters.get(timeZone);
  if (!formatter) {
    formatter = new Intl.DateTimeFormat('en-US', {
      timeZone,
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
      hour: '2-digit',
      minute: '2-digit',
      second: '2-digit',
      hourCycle: 'h23',
    });
    if (zoneFormatters.size >= 8) zoneFormatters.clear();
    zoneFormatters.set(timeZone, formatter);
  }
  const parts = formatter.formatToParts(date);
  const values: Record<string, number> = {};
  for (const part of parts) {
    if (part.type !== 'literal') values[part.type] = Number(part.value);
  }
  return values;
}

function dayKeyFromUtcDate(date: Date): string {
  const year = String(date.getUTCFullYear()).padStart(4, '0');
  const month = String(date.getUTCMonth() + 1).padStart(2, '0');
  const day = String(date.getUTCDate()).padStart(2, '0');
  return `${year}-${month}-${day}`;
}

function parseDayKey(dayKey: string) {
  const match = DAY_KEY.exec(dayKey);
  if (!match) throw new RangeError('Invalid calendar day: ' + dayKey);
  return { year: Number(match[1]), month: Number(match[2]), day: Number(match[3]) };
}

function shiftDayKey(dayKey: string, days: number): string {
  const { year, month, day } = parseDayKey(dayKey);
  return dayKeyFromUtcDate(new Date(Date.UTC(year, month - 1, day + days)));
}

function isWeekendDayKey(dayKey: string): boolean {
  const { year, month, day } = parseDayKey(dayKey);
  const weekday = new Date(Date.UTC(year, month - 1, day)).getUTCDay();
  return weekday === 0 || weekday === 6;
}

type CalendarRange = [start: string, end: string];

function companyCalendarRules(calendar: CompanyCalendar) {
  const workingDays = new Set<string>();
  for (const item of calendar.workingDays) {
    if (DAY_KEY.test(item.date)) workingDays.add(item.date);
  }

  const intervals: CalendarRange[] = calendar.holidays
    .filter(item => DAY_KEY.test(item.startDate) && DAY_KEY.test(item.endDate) && item.startDate <= item.endDate)
    .map(item => [item.startDate, item.endDate] as CalendarRange)
    .sort((a, b) => (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : a[1] < b[1] ? -1 : a[1] > b[1] ? 1 : 0));
  const ranges: CalendarRange[] = [];
  for (const [start, end] of intervals) {
    const previous = ranges[ranges.length - 1];
    if (previous && start <= previous[1]) {
      if (end > previous[1]) previous[1] = end;
    } else {
      ranges.push([start, end]);
    }
  }
  return { workingDays, ranges };
}

function isCompanyHoliday(dayKey: string, ranges: readonly CalendarRange[]): boolean {
  let low = 0;
  let high = ranges.length - 1;
  while (low <= high) {
    const middle = (low + high) >> 1;
    const [start, end] = ranges[middle];
    if (dayKey < start) high = middle - 1;
    else if (dayKey > end) low = middle + 1;
    else return true;
  }
  return false;
}

/** Calendar date (YYYY-MM-DD) of an instant in the project time zone. */
export function projectDateKey(value: DateInput, timeZone = PROJECT_TIME_ZONE): string {
  const parts = zonedParts(toDate(value), timeZone);
  const year = String(parts.year).padStart(4, '0');
  const month = String(parts.month).padStart(2, '0');
  const day = String(parts.day).padStart(2, '0');
  return `${year}-${month}-${day}`;
}

/** Convert displayed deadlines to the same project day used to calculate them. */
export function reviewDeadlineDateKey(value?: string | null): string | null {
  if (!value) return null;
  // A calendar-only legacy value denotes that date, not UTC midnight.
  const wallClock = /^\d{4}-\d{2}-\d{2}(?:$|T\d{2}:\d{2}(?::\d{2}(?:\.\d+)?)?$)/.test(value);
  const date = new Date(wallClock && value.includes('T') ? value + 'Z' : value);
  if (!Number.isFinite(date.getTime())) return null;
  if (wallClock) return dayKeyFromUtcDate(date) === value.slice(0, 10) ? value.slice(0, 10) : null;
  return projectDateKey(date);
}

export function reviewDeadlineDays(value?: string | null, now = new Date()): number | null {
  const deadline = reviewDeadlineDateKey(value);
  if (!deadline || !Number.isFinite(now.getTime())) return null;
  return (Date.parse(deadline) - Date.parse(projectDateKey(now))) / 86_400_000;
}

/** Project-zone midnight of a YYYY-MM-DD calendar day, independent of the host time zone. */
export function projectMidnight(dayKey: string, timeZone = PROJECT_TIME_ZONE): Date {
  const { year, month, day } = parseDayKey(dayKey);
  const target = Date.UTC(year, month - 1, day);
  let guess = target;
  // Resolve the zone offset for this wall-clock time; two passes are normally enough.
  for (let i = 0; i < 4; i++) {
    const parts = zonedParts(new Date(guess), timeZone);
    const represented = Date.UTC(parts.year, parts.month - 1, parts.day, parts.hour, parts.minute, parts.second);
    const next = target - (represented - guess);
    if (next === guess) break;
    guess = next;
  }
  return new Date(guess);
}

/**
 * Holiday values may be date-only strings (YYYY-MM-DD, as used by input[type=date])
 * or ISO timestamps. Timestamps with an explicit offset are converted to a project
 * calendar date; date-only values and zoneless timestamps use their literal date.
 */
export function normalizeHolidays(holidays: readonly (string | null | undefined)[] = [], timeZone = PROJECT_TIME_ZONE): Set<string> {
  const result = new Set<string>();
  for (const raw of holidays) {
    if (!raw) continue;
    const value = String(raw).trim();
    const dateOnly = value.slice(0, 10);
    if (!DAY_KEY.test(dateOnly)) {
      const parsed = new Date(value);
      if (!Number.isNaN(parsed.getTime())) result.add(projectDateKey(parsed, timeZone));
      continue;
    }
    if (value.length === 10) {
      result.add(value);
    } else if (/[zZ]$|[+-]\d{2}:?\d{2}$/.test(value)) {
      const parsed = new Date(value);
      if (!Number.isNaN(parsed.getTime())) result.add(projectDateKey(parsed, timeZone));
    } else {
      result.add(dateOnly);
    }
  }
  return result;
}

/** Years (YYYY) that the company calendar has at least one holiday or make-up working day in. */
export function companyCalendarCoveredYears(calendar: Pick<CompanyCalendar, 'holidays' | 'workingDays'>): Set<number> {
  const years = new Set<number>();
  for (const item of calendar.holidays || []) {
    if (!DAY_KEY.test(item.startDate) || !DAY_KEY.test(item.endDate) || item.startDate > item.endDate) continue;
    const first = Number(item.startDate.slice(0, 4)), last = Number(item.endDate.slice(0, 4));
    for (let year = first; year <= last && year - first <= 5; year++) years.add(year);
  }
  for (const item of calendar.workingDays || []) if (DAY_KEY.test(item.date)) years.add(Number(item.date.slice(0, 4)));
  return years;
}

/** Whether the company calendar has any entry in a year (a holiday range covers every year it spans). */
export function companyCalendarCovers(calendar: Pick<CompanyCalendar, 'holidays' | 'workingDays'>): (year: number) => boolean {
  const years = new Set<number>();
  const spans: [number, number][] = [];
  for (const item of calendar.holidays || []) {
    if (!DAY_KEY.test(item.startDate) || !DAY_KEY.test(item.endDate) || item.startDate > item.endDate) continue;
    spans.push([Number(item.startDate.slice(0, 4)), Number(item.endDate.slice(0, 4))]);
  }
  for (const item of calendar.workingDays || []) if (DAY_KEY.test(item.date)) years.add(Number(item.date.slice(0, 4)));
  return year => years.has(year) || spans.some(([first, last]) => first <= year && year <= last);
}

/** A company calendar that never synced (no revision, no entries) carries no information. */
export function usableCompanyCalendar(calendar?: CompanyCalendar | null): CompanyCalendar | undefined {
  if (!calendar) return undefined;
  return calendar.revision !== null || calendar.holidays.length || calendar.workingDays.length ? calendar : undefined;
}

export interface DeadlineCalendarInfo {
  deadline: Date;
  /** A company calendar was supplied but has never synced, so project holidays were used. */
  calendarUnavailable: boolean;
  /** Years the counted period crossed for which the company calendar has no entries; project holidays were used. */
  missingYears: number[];
}

/**
 * Add working days to the project calendar day containing `start`, skipping weekends
 * and holidays. A company calendar, when present, replaces project holidays for the
 * years it covers and is evaluated on the Shanghai calendar with make-up working days
 * taking priority. Years it does not cover (and a calendar that never synced) fall back
 * to the project's own holidays, and are reported so callers can warn the user.
 * The result is midnight of the deadline day in the project time zone.
 */
export function calculateDeadlineDetails(
  start: DateInput,
  workingDays: number,
  holidays: readonly (string | null | undefined)[] = [],
  timeZone = PROJECT_TIME_ZONE,
  calendar?: CompanyCalendar | null,
): DeadlineCalendarInfo {
  const company = usableCompanyCalendar(calendar);
  const calendarUnavailable = !!calendar && !company;
  const effectiveTimeZone = calendar ? PROJECT_TIME_ZONE : timeZone;
  const startKey = projectDateKey(start, effectiveTimeZone);
  const requested = Number(workingDays);
  const days = Number.isFinite(requested) ? Math.max(0, Math.trunc(requested)) : 0;
  if (days === 0) return { deadline: projectMidnight(startKey, effectiveTimeZone), calendarUnavailable, missingYears: [] };

  const holidaySet = normalizeHolidays(holidays, effectiveTimeZone);
  const companyRules = company ? companyCalendarRules(company) : null;
  const covers = company ? companyCalendarCovers(company) : null;
  const missing = new Set<number>();
  let dayKey = startKey;
  let counted = 0;
  let guard = 0;
  while (counted < days && guard++ < 3660) {
    dayKey = shiftDayKey(dayKey, 1);
    const year = Number(dayKey.slice(0, 4));
    if (companyRules && covers!(year)) {
      const working = companyRules.workingDays.has(dayKey) ||
        (!isCompanyHoliday(dayKey, companyRules.ranges) && !isWeekendDayKey(dayKey));
      if (working) counted++;
    } else {
      if (companyRules) missing.add(year);
      if (!isWeekendDayKey(dayKey) && !holidaySet.has(dayKey)) counted++;
    }
  }
  return {
    deadline: projectMidnight(dayKey, effectiveTimeZone),
    calendarUnavailable,
    missingYears: [...missing].sort((a, b) => a - b),
  };
}

export function calculateDeadline(
  start: DateInput,
  workingDays: number,
  holidays: readonly (string | null | undefined)[] = [],
  timeZone = PROJECT_TIME_ZONE,
  calendar?: CompanyCalendar | null,
  report?: (info: DeadlineCalendarInfo) => void,
): Date {
  const info = calculateDeadlineDetails(start, workingDays, holidays, timeZone, calendar);
  report?.(info);
  return info.deadline;
}

/** One line for the UI; empty when the deadline used the company calendar throughout. */
export function deadlineCalendarWarning(info: { calendarUnavailable?: boolean; missingYears?: readonly number[] } | null | undefined): string {
  if (!info) return '';
  if (info.calendarUnavailable)
    return 'Company calendar has never synced: deadlines use Monday to Friday and this project\'s own holidays. Check them once the calendar is available.';
  if (info.missingYears?.length)
    return `No company calendar entries for ${info.missingYears.join(', ')}: deadlines in ${info.missingYears.length === 1 ? 'that year' : 'those years'} use Monday to Friday and this project's own holidays. Check them once NB Workbench has the calendar.`;
  return '';
}

export type ReviewCycleConfig = { roundACycle?: number | null; otherRoundsCycle?: number | null };

/** Round A uses roundACycle (default 14); later rounds use otherRoundsCycle (default 7). */
export function reviewCycleDays(round: unknown, config: ReviewCycleConfig = {}): number {
  const firstRound = String(round || 'A').trim().toUpperCase() === 'A';
  const configured = Number(firstRound ? config.roundACycle : config.otherRoundsCycle);
  if (Number.isFinite(configured) && configured > 0) return Math.trunc(configured);
  return firstRound ? 14 : 7;
}
