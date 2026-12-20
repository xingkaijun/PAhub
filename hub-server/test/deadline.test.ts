import test from 'node:test';
import assert from 'node:assert/strict';
import { createStore } from 'zustand/vanilla';
import {
  PROJECT_TIME_ZONE,
  calculateDeadline,
  calculateDeadlineDetails,
  deadlineCalendarWarning,
  normalizeHolidays,
  projectDateKey,
  projectMidnight,
  reviewCycleDays,
} from '../../lib/deadline.ts';
import { nextRoundLabel, roundToLetters } from '../../lib/rounds.ts';
import { historyDay } from '../src/pcf-history.ts';
import { createProjectSlice } from '../../store/projectSlice.ts';
import type { AppState } from '../../store/types.ts';
import type { CompanyCalendar, Drawing } from '../../types.ts';

const originalTZ = process.env.TZ;
function withTimeZone<T>(timeZone: string, run: () => T): T {
  process.env.TZ = timeZone;
  try {
    return run();
  } finally {
    if (originalTZ === undefined) delete process.env.TZ;
    else process.env.TZ = originalTZ;
  }
}

function isoAt(dayKey: string, time: string) {
  return new Date(`${dayKey}T${time}+08:00`).toISOString();
}

function companyCalendar(
  holidays: CompanyCalendar['holidays'] = [],
  workingDays: CompanyCalendar['workingDays'] = [],
): CompanyCalendar {
  return { revision: 1, holidays, workingDays, syncedAt: '2026-01-01T00:00:00.000Z', stale: false };
}

test('project time zone is Asia/Shanghai and independent of the host zone', () => {
  assert.equal(PROJECT_TIME_ZONE, 'Asia/Shanghai');
  assert.equal(projectDateKey('2026-11-09T00:30:00+08:00'), '2026-11-09');
  assert.equal(projectDateKey('2026-11-08T16:30:00Z'), '2026-11-09');
  assert.equal(projectDateKey('2026-11-09T15:59:59Z'), '2026-11-09');
  assert.equal(projectDateKey('2026-11-09T16:00:00Z'), '2026-11-10');
});

test('deadline is project midnight so toISOString stays stable on every host zone', () => {
  const expected = '2026-11-09T16:00:00.000Z';
  assert.equal(projectMidnight('2026-11-10').toISOString(), expected);
  for (const timeZone of ['UTC', 'America/Los_Angeles', 'Pacific/Kiritimati', 'Asia/Shanghai']) {
    withTimeZone(timeZone, () => {
      assert.equal(projectMidnight('2026-11-10').toISOString(), expected, timeZone);
      assert.equal(calculateDeadline('2026-11-09T00:30:00+08:00', 1).toISOString(), expected, timeZone);
    });
  }
});

test('weekend skipping starts after the project calendar day containing the start instant', () => {
  // Friday 2026-11-06 -> Monday 2026-11-09
  assert.equal(calculateDeadline(isoAt('2026-11-06', '10:00:00'), 1).toISOString(), '2026-11-08T16:00:00.000Z');
  assert.equal(projectDateKey(calculateDeadline(isoAt('2026-11-06', '10:00:00'), 1)), '2026-11-09');
  // A full Friday week: Mon 2026-11-02 + 5 working days -> Mon 2026-11-09.
  assert.equal(projectDateKey(calculateDeadline(isoAt('2026-11-02', '09:00:00'), 5)), '2026-11-09');
  // Starting on Saturday: Sunday is skipped, so 1 working day lands on Monday.
  assert.equal(projectDateKey(calculateDeadline(isoAt('2026-11-07', '12:00:00'), 1)), '2026-11-09');
  // Starting on Sunday: Monday is the first working day.
  assert.equal(projectDateKey(calculateDeadline(isoAt('2026-11-08', '12:00:00'), 1)), '2026-11-09');
  // The start day itself is never counted.
  assert.equal(projectDateKey(calculateDeadline(isoAt('2026-11-09', '08:00:00'), 1)), '2026-11-10');
  assert.equal(projectDateKey(calculateDeadline(isoAt('2026-11-09', '08:00:00'), 0)), '2026-11-09');
});

test('Beijing 00:00-08:00 uses the new project day regardless of server time zone', () => {
  const start = '2026-11-09T00:30:00+08:00';
  const expectedDate = '2026-11-09T16:00:00.000Z';
  for (const timeZone of ['UTC', 'Asia/Shanghai', 'America/Los_Angeles', 'Pacific/Kiritimati']) {
    withTimeZone(timeZone, () => {
      const startDate = new Date(start);
      const previous = projectDateKey(new Date(startDate.getTime() - 24 * 60 * 60 * 1000));
      // In UTC/LA-like host zones the naive implementation sees Sunday and would pick 11-10.
      if (['UTC', 'America/Los_Angeles'].includes(timeZone)) assert.equal(startDate.getDay(), 0, timeZone);
      assert.equal(previous, '2026-11-08', timeZone);
      assert.equal(projectDateKey(startDate), '2026-11-09', timeZone);
      assert.equal(calculateDeadline(startDate, 1).toISOString(), expectedDate, timeZone);
      assert.equal(historyDay(start), '2026-11-09', timeZone);
    });
  }
  assert.equal(projectDateKey(start), '2026-11-09');
});

test('holidays accept date-only and ISO values including the UTC offset crossing the project day', () => {
  // Date-only holiday (input[type=date]).
  assert.equal(projectDateKey(calculateDeadline(isoAt('2026-11-09', '00:30:00'), 1, ['2026-11-10'])), '2026-11-11');
  // Z timestamp at 2026-11-09T16:00Z is 2026-11-10 in Shanghai.
  assert.deepEqual([...normalizeHolidays(['2026-11-09T16:00:00.000Z'])], ['2026-11-10']);
  assert.equal(projectDateKey(calculateDeadline(isoAt('2026-11-09', '00:30:00'), 1, ['2026-11-09T16:00:00.000Z'])), '2026-11-11');
  // Z timestamp before Shanghai midnight stays on the same project day.
  assert.deepEqual([...normalizeHolidays(['2026-11-10T15:59:59.000Z'])], ['2026-11-10']);
  // Explicit +08:00 offset.
  assert.deepEqual([...normalizeHolidays(['2026-11-10T00:00:00+08:00'])], ['2026-11-10']);
  // Zoneless local timestamp and date-only values keep their literal date.
  assert.deepEqual([...normalizeHolidays(['2026-11-10T00:00:00', '2026-11-11', '', null as any])], ['2026-11-10', '2026-11-11']);
  // Two holidays in a row stretch the deadline further.
  assert.equal(projectDateKey(calculateDeadline(isoAt('2026-11-09', '00:30:00'), 2, ['2026-11-10', '2026-11-11T00:00:00.000Z'])), '2026-11-13');
});

test('company calendar handles Spring Festival ranges, make-up days and ignores project holidays', () => {
  const springFestival = companyCalendar(
    [{ id: 'spring', name: 'Spring Festival', startDate: '2026-02-15', endDate: '2026-02-23' }],
    [{ id: 'makeup-feb-14', name: 'Make-up workday', date: '2026-02-14' }],
  );
  assert.equal(projectDateKey(calculateDeadline(isoAt('2026-02-13', '09:00:00'), 1, [], undefined, springFestival)), '2026-02-14');
  assert.equal(projectDateKey(calculateDeadline(isoAt('2026-02-14', '09:00:00'), 1, [], undefined, springFestival)), '2026-02-24');

  // A calendar covering 2026 replaces project holidays in 2026.
  const covering = companyCalendar([], [{ id: 'makeup-jan', name: 'Make-up workday', date: '2026-01-04' }]);
  assert.equal(projectDateKey(calculateDeadline(isoAt('2026-02-13', '09:00:00'), 1, ['2026-02-16'], undefined, covering)), '2026-02-16');
  // A synced calendar with no 2026 entries falls back to project holidays for 2026 and reports the gap.
  const emptyCalendar = companyCalendar();
  const gap = calculateDeadlineDetails(isoAt('2026-02-13', '09:00:00'), 1, ['2026-02-16'], undefined, emptyCalendar);
  assert.equal(projectDateKey(gap.deadline), '2026-02-17');
  assert.deepEqual(gap.missingYears, [2026]);
  assert.equal(gap.calendarUnavailable, false);
  assert.equal(projectDateKey(calculateDeadline(isoAt('2026-02-13', '09:00:00'), 1, ['2026-02-16'])), '2026-02-17');
});

test('M1: a never-synced company calendar keeps project holidays and says so', () => {
  const unsynced: CompanyCalendar = { revision: null, holidays: [], workingDays: [], syncedAt: null, stale: true };
  const info = calculateDeadlineDetails(isoAt('2026-02-13', '09:00:00'), 1, ['2026-02-16'], undefined, unsynced);
  assert.equal(projectDateKey(info.deadline), '2026-02-17');
  assert.equal(info.calendarUnavailable, true);
  assert.deepEqual(info.missingYears, []);
  assert.match(deadlineCalendarWarning(info), /never synced/);
  // The convenience wrapper reports the same information.
  let reported: unknown;
  assert.equal(projectDateKey(calculateDeadline(isoAt('2026-02-13', '09:00:00'), 1, ['2026-02-16'], undefined, unsynced, i => { reported = i; })), '2026-02-17');
  assert.deepEqual(reported, info);
});

test('M1: a period running into a year the company calendar lacks uses project holidays there and reports it', () => {
  // 2026 is covered (Christmas off), 2027 has no entries yet; the project marks 2027-01-04 as a holiday.
  const calendar = companyCalendar([{ id: 'xmas', name: 'Christmas', startDate: '2026-12-25', endDate: '2026-12-25' }]);
  const info = calculateDeadlineDetails(isoAt('2026-12-23', '09:00:00'), 4, ['2026-12-28', '2027-01-04'], undefined, calendar);
  // 12-24 (1), 12-25 company holiday, 12-28 counted (project holiday ignored in a covered year) (2),
  // 12-29 (3), 12-30 (4)  -> no crossing yet
  assert.equal(projectDateKey(info.deadline), '2026-12-30');
  assert.deepEqual(info.missingYears, []);
  const crossing = calculateDeadlineDetails(isoAt('2026-12-30', '09:00:00'), 3, ['2027-01-04'], undefined, calendar);
  // 12-31 (1), 2027-01-01 Fri (2), 01-04 project holiday skipped, 01-05 (3)
  assert.equal(projectDateKey(crossing.deadline), '2027-01-05');
  assert.deepEqual(crossing.missingYears, [2027]);
  assert.match(deadlineCalendarWarning(crossing), /No company calendar entries for 2027/);
  assert.equal(deadlineCalendarWarning(info), '');
});

test('company calendar crosses years with range holidays and weekend make-up days', () => {
  const newYear = companyCalendar(
    [{ id: 'new-year', name: 'New Year', startDate: '2025-12-31', endDate: '2026-01-02' }],
    [{ id: 'makeup-jan-03', name: 'Make-up workday', date: '2026-01-03' }],
  );
  assert.equal(projectDateKey(calculateDeadline(isoAt('2025-12-30', '09:00:00'), 2, [], undefined, newYear)), '2026-01-05');
});

test('company calendar keeps Shanghai dates and make-up days regardless of host time zone', () => {
  const sundayMakeup = companyCalendar([], [{ id: 'makeup-jun-28', name: 'Make-up workday', date: '2026-06-28' }]);
  withTimeZone('America/Los_Angeles', () => {
    assert.equal(projectDateKey(calculateDeadline(isoAt('2026-06-27', '09:00:00'), 1, [], undefined, sundayMakeup)), '2026-06-28');
    assert.equal(projectDateKey(calculateDeadline('2026-06-27T16:30:00Z', 1, [], undefined, sundayMakeup)), '2026-06-29');
    assert.equal(projectDateKey(calculateDeadline('2026-06-27T16:30:00Z', 1, [], 'UTC', sundayMakeup)), '2026-06-29');
  });
});

test('company calendar checks large holiday ranges without expanding every date', { timeout: 1000 }, () => {
  const hugeRange = companyCalendar(
    [{ id: 'long-range', name: 'Long range', startDate: '0001-01-01', endDate: '9999-12-31' }],
    [{ id: 'makeup', name: 'Make-up workday', date: '2026-02-14' }],
  );
  assert.equal(projectDateKey(calculateDeadline(isoAt('2026-02-13', '09:00:00'), 1, [], undefined, hugeRange)), '2026-02-14');
});

test('store passes company calendar to calculations and keeps shared holidays local-readonly', () => {
  const store = createStore<AppState>()((...args) => ({ ...createProjectSlice(...args) } as AppState));
  const initialCalendar = companyCalendar();
  const nextCalendar = companyCalendar(
    [{ id: 'nov-10', name: 'November holiday', startDate: '2026-11-10', endDate: '2026-11-10' }],
  );
  const startAt = '2026-11-09T01:00:00.000Z';
  const reviewing = {
    id: 'reviewing',
    customId: '001',
    drawingNo: 'D1',
    title: 'Reviewing',
    discipline: 'Hull',
    assignees: [],
    status: 'Reviewing',
    currentRound: 'A',
    version: '1',
    manualCommentsCount: 0,
    manualOpenCommentsCount: 0,
    reviewDeadline: 'keep-this-deadline',
    logs: [],
    remarks: [],
    statusHistory: [{ id: 'start', content: 'Status: Pending -> Reviewing', createdAt: startAt }],
  } satisfies Drawing;
  store.setState({
    session: {
      mode: 'kjx',
      admin: false,
      requiresPassword: false,
      permissions: ['settings.write', 'project.settings', 'bulk.import', 'drawing.update'],
    } as any,
    activeProjectId: 'p',
    isEditMode: true,
    data: {
      lastUpdated: startAt,
      settings: {
        reviewers: [],
        disciplineDefaults: { Hull: 'A' },
        holidays: ['2026-10-01'],
        roundACycle: 1,
        otherRoundsCycle: 2,
        companyCalendar: initialCalendar,
      },
      projects: [{
        id: 'p',
        name: 'Project',
        conf: {
          reviewers: [],
          disciplineDefaults: { Hull: 'A' },
          holidays: ['2026-10-01'],
          roundACycle: 1,
          otherRoundsCycle: 2,
        },
        drawings: [reviewing],
      }],
    },
  } as any);

  store.getState().updateSettings({ holidays: ['2099-01-01'], companyCalendar: nextCalendar });
  let state = store.getState();
  assert.deepEqual(state.data.settings.holidays, ['2026-10-01']);
  assert.deepEqual(state.data.settings.companyCalendar, nextCalendar);
  assert.equal(state.data.projects[0].drawings[0].reviewDeadline, 'keep-this-deadline');

  store.getState().addDrawing({
    ...reviewing,
    id: 'new-drawing',
    receivedDate: startAt,
    category: 'A',
    deadline: undefined,
    reviewDeadline: undefined,
    statusHistory: [],
  } as Drawing);
  const added = store.getState().data.projects[0].drawings.find(drawing => drawing.id === 'new-drawing')!;
  assert.equal(added.deadline, '2026-11-11');

  store.getState().updateProjectConfig('p', { holidays: ['2099-02-02'], roundACycle: 2 });
  state = store.getState();
  assert.deepEqual(state.data.projects[0].conf.holidays, ['2026-10-01']);
  assert.equal(state._dirtyConfKeys.has('holidays'), false);
  assert.equal(state.data.projects[0].drawings.find(drawing => drawing.id === 'reviewing')!.reviewDeadline, '2026-11-11T16:00:00.000Z');
});

test('review cycle days follow round A vs later rounds', () => {
  assert.equal(reviewCycleDays('A', {}), 14);
  assert.equal(reviewCycleDays('B', {}), 7);
  assert.equal(reviewCycleDays('A', { roundACycle: 10, otherRoundsCycle: 5 }), 10);
  assert.equal(reviewCycleDays('AB', { roundACycle: 10, otherRoundsCycle: 5 }), 5);
  assert.equal(reviewCycleDays(undefined, { roundACycle: 0, otherRoundsCycle: -1 }), 14);
});

test('lib rounds turn Z into AA and AA into AB', () => {
  assert.deepEqual([1, 2, 26, 27, 28].map(roundToLetters), ['A', 'B', 'Z', 'AA', 'AB']);
  assert.equal(nextRoundLabel('Z'), 'AA');
  assert.equal(nextRoundLabel('AA'), 'AB');
  assert.equal(nextRoundLabel('AZ'), 'BA');
});
