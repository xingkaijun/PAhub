import test from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { NbwCalendar, readCalendar } from '../src/nbw-calendar.ts';
import type { CompanyCalendar } from '../../types.ts';

const rawCalendar = () => ({
  revision: 4,
  holidays: [{ id: 'spring', name: 'Spring Festival', startDate: '2026-02-15', endDate: '2026-02-23' }],
  workingDays: [{ id: 'makeup', name: 'Make-up workday', date: '2026-02-14' }],
});

const emptyStale = (): CompanyCalendar => ({
  revision: null,
  holidays: [],
  workingDays: [],
  syncedAt: null,
  stale: true,
});

test('cold start is empty and stale, and successful snapshots persist across instances', async () => {
  const db = new DatabaseSync(':memory:');
  const first = new NbwCalendar(db, async () => rawCalendar());
  assert.deepEqual(first.current(), emptyStale());

  const refreshed = await first.refresh();
  assert.equal(refreshed.revision, 4);
  assert.equal(refreshed.stale, false);
  assert.ok(refreshed.syncedAt);
  assert.deepEqual(refreshed.holidays, rawCalendar().holidays);
  assert.deepEqual(refreshed.workingDays, rawCalendar().workingDays);

  const reopened = new NbwCalendar(db, async () => assert.fail('cached startup must not load'));
  assert.deepEqual(reopened.current(), refreshed);

  refreshed.holidays[0].name = 'mutated caller copy';
  assert.equal(reopened.current().holidays[0].name, 'Spring Festival');
});

test('failed or invalid refreshes keep the last successful snapshot, mark stale and recover', async () => {
  const db = new DatabaseSync(':memory:');
  let mode: 'ok' | 'throw' | 'invalid' | 'recover' = 'ok';
  const calendar = new NbwCalendar(db, async () => {
    if (mode === 'throw') throw new Error('NBW unavailable');
    if (mode === 'invalid') return { ...rawCalendar(), revision: -1 };
    if (mode === 'recover') return {
      ...rawCalendar(),
      revision: 5,
      workingDays: [{ id: 'makeup-2', name: 'Later make-up workday', date: '2026-02-28' }],
    };
    return rawCalendar();
  });

  const saved = await calendar.refresh();
  mode = 'throw';
  const failed = await calendar.refresh();
  assert.equal(failed.stale, true);
  assert.deepEqual({ ...failed, stale: false }, saved);

  const reopened = new NbwCalendar(db, async () => assert.fail('stale snapshot should come from SQLite'));
  assert.equal(reopened.current().stale, true);
  assert.deepEqual({ ...reopened.current(), stale: false }, saved);

  mode = 'invalid';
  const invalid = await calendar.refresh();
  assert.equal(invalid.stale, true);
  assert.equal(invalid.revision, 4);

  mode = 'recover';
  const recovered = await calendar.refresh();
  assert.equal(recovered.stale, false);
  assert.equal(recovered.revision, 5);
  assert.equal(recovered.workingDays[0].date, '2026-02-28');
  assert.equal(new NbwCalendar(db, async () => assert.fail('recovered snapshot should be cached')).current().revision, 5);
});

test('readCalendar rejects a malformed envelope but only skips (and logs) malformed rows', () => {
  assert.deepEqual(readCalendar(rawCalendar()), {
    ...rawCalendar(),
    syncedAt: null,
    stale: false,
  });

  const tooMany = Array.from({ length: 2001 }, (_, index) => ({
    id: `h-${index}`,
    name: 'Holiday',
    startDate: '2026-01-01',
    endDate: '2026-01-01',
  }));
  const invalid: unknown[] = [
    null,
    {},
    { ...rawCalendar(), revision: null },
    { ...rawCalendar(), revision: -1 },
    { ...rawCalendar(), revision: 1.5 },
    { ...rawCalendar(), holidays: tooMany },
    { ...rawCalendar(), workingDays: tooMany.map((row, index) => ({ id: `w-${index}`, name: row.name, date: '2026-01-01' })) },
  ];
  for (const value of invalid) assert.throws(() => readCalendar(value, () => {}), /Invalid company calendar/);

  const good = rawCalendar();
  const badRows: [unknown, 'holidays' | 'workingDays'][] = [
    [{ ...good.holidays[0], id: ' ' }, 'holidays'],
    [{ ...good.holidays[0], id: 'invalid-day', startDate: '2026-02-30' }, 'holidays'],
    [{ ...good.holidays[0], id: 'reversed', startDate: '2026-02-24', endDate: '2026-02-23' }, 'holidays'],
    [null, 'holidays'],
    [{ ...good.workingDays[0], id: 'short-date', date: '2026-2-3' }, 'workingDays'],
    [good.workingDays[0], 'workingDays'], // duplicate id
  ];
  for (const [row, key] of badRows) {
    const logs: string[] = [];
    const parsed = readCalendar({ ...good, [key]: [...good[key], row] }, message => logs.push(message));
    assert.deepEqual(parsed.holidays, good.holidays);
    assert.deepEqual(parsed.workingDays, good.workingDays);
    assert.equal(logs.length, 1);
    assert.match(logs[0], new RegExp(`skipped 1 invalid row\\(s\\): ${key}\\[1\\]`));
  }
});

test('M3: control characters in NB Workbench names are cleaned instead of rejecting the calendar', async () => {
  const db = new DatabaseSync(':memory:');
  const logs: string[] = [];
  const raw = {
    ...rawCalendar(),
    holidays: [{ ...rawCalendar().holidays[0], name: 'Spring\tFestival\n' }],
    workingDays: [{ ...rawCalendar().workingDays[0], name: '\u0007Make-up' }],
  };
  assert.deepEqual(readCalendar(raw, message => logs.push(message)).holidays[0].name, 'Spring Festival');
  assert.deepEqual(logs, []);
  const calendar = new NbwCalendar(db, async () => raw);
  const refreshed = await calendar.refresh();
  assert.equal(refreshed.stale, false);
  assert.equal(refreshed.holidays[0].name, 'Spring Festival');
  assert.equal(refreshed.workingDays[0].name, 'Make-up');
});

test('M1: collect reports deadlines computed without company calendar data', () => {
  const calendar = new NbwCalendar(new DatabaseSync(':memory:'), async () => rawCalendar());
  const outside = calendar.note; // no collector active: ignored
  outside({ deadline: new Date(), calendarUnavailable: true, missingYears: [2027] });
  const { result, warning } = calendar.collect(() => {
    calendar.note({ deadline: new Date(), calendarUnavailable: false, missingYears: [2028, 2027] });
    calendar.note({ deadline: new Date(), calendarUnavailable: false, missingYears: [2027] });
    return 7;
  });
  assert.equal(result, 7);
  assert.deepEqual(warning, { calendarUnavailable: false, missingYears: [2027, 2028] });
  assert.equal(calendar.collect(() => null).warning, null);
});

test('concurrent refresh calls share one upstream request', async () => {
  const db = new DatabaseSync(':memory:');
  let calls = 0;
  let release!: (value: unknown) => void;
  const calendar = new NbwCalendar(db, () => {
    calls++;
    return new Promise(resolve => { release = resolve; });
  });

  const first = calendar.refresh();
  const second = calendar.refresh();
  assert.strictEqual(first, second);
  assert.equal(calls, 1);

  release(rawCalendar());
  const [a, b] = await Promise.all([first, second]);
  assert.deepEqual(a, b);
  assert.equal(calls, 1);
});
