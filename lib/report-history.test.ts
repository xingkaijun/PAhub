import test from 'node:test';
import assert from 'node:assert/strict';
import type { Drawing, Project, ReviewTrackerData } from '../types';
import { createClientUuid } from './client-uuid';
import { historicalTransmittal, reportBucket, reportDateRange, statusTransitionTarget } from './report-history';
import { reviewDeadlineDateKey, reviewDeadlineDays } from './deadline';
import { buildReviewTrackerCsv } from './tracker-csv';
import { lobbyTotals, toLobbyCards } from '../components/lobby/lobbyModel';
import { createReviewTrackerSlice } from '../store/reviewTrackerSlice';
import { projectsApi } from '../services/api/projectsApi';

const drawing: Drawing = {
  id: 'drawing-1', customId: '1', drawingNo: 'DX-1', title: 'Pump room', discipline: 'Machinery',
  status: 'Approved', currentRound: 'C', assignees: [], version: 'A', manualCommentsCount: 17,
  manualOpenCommentsCount: 12, statusHistory: [], logs: [], remarks: [],
};
const at = (d: number) => new Date(2026, 8, d, 12).toISOString();

test('historical transmittal uses chronological dispatch history and does not invent missing details', () => {
  const target = { ...drawing, statusHistory: [
    { id: 'later', createdAt: at(21), content: 'Status: Reviewing -> Approved | Round: B -> C' },
    { id: 'latest-in-range', createdAt: at(2), content: 'Status: Reviewing -> Waiting Reply | Round: A -> B | Comments: 6/3 -> 7/4' },
    { id: 'older', createdAt: at(1), content: 'Status: Reviewing -> Approved' },
  ] };
  const rows = historicalTransmittal([target], reportDateRange('2026-09-01', '2026-09-03')!);
  assert.deepEqual(rows.map(({ status, round, openComments, totalComments }) => ({ status, round, openComments, totalComments })),
    [{ status: 'Waiting Reply', round: 'B', openComments: 4, totalComments: 7 }]);
  const earlier = historicalTransmittal([target], reportDateRange('2026-09-01', '2026-09-01')!);
  assert.equal(earlier[0].round, null);
  assert.equal(earlier[0].totalComments, null);
});

test('report range rejects empty/reversed dates and clamps split weeks to requested interval', () => {
  assert.equal(reportDateRange('', '2026-09-30'), null);
  assert.equal(reportDateRange('2026-09-30', '2026-09-29'), null);
  assert.equal(reportDateRange('2026-09-31', '2026-10-01'), null);
  const range = reportDateRange('2026-08-20', '2026-09-30')!;
  const first = reportBucket(new Date(2026, 7, 17), false, range.start, range.end);
  const last = reportBucket(new Date(2026, 8, 28), false, range.start, range.end);
  assert.equal(+first.start, +range.start);
  assert.equal(+last.end, +range.end);
  assert.equal(+range.exclusiveEnd, +new Date(2026, 9, 1));
  assert.equal(statusTransitionTarget('Status: Waiting Reply -> Reviewing | Round: A -> B'), 'Reviewing');
  assert.equal(statusTransitionTarget('Editing notes -> Approved'), null);
});

test('the Tracker calendar, CSV and deadline labels agree across viewer time zones', () => {
  const deadline = '2026-12-08T16:00:00Z'; // Shanghai midnight at the start of 9 Dec.
  const dueDay = new Date('2026-12-09T04:00:00Z'), afterCutoff = new Date('2026-12-09T16:00:00Z');
  const tz = process.env.TZ;
  try {
    for (const zone of ['Asia/Shanghai', 'America/Los_Angeles']) {
      process.env.TZ = zone;
      assert.equal(reviewDeadlineDateKey(deadline), '2026-12-09');
      assert.equal(reviewDeadlineDateKey('2026-12-09T18:00:00'), '2026-12-09');
      assert.equal(reviewDeadlineDays(deadline, dueDay), 0);
      assert.equal(reviewDeadlineDays(deadline, afterCutoff), -1);
      assert.match(buildReviewTrackerCsv([{ ...drawing, reviewDeadline: deadline }], {}, dueDay), /0d left,2026-12-09/);
    }
  } finally {
    if (tz === undefined) delete process.env.TZ; else process.env.TZ = tz;
  }
});

test('lobby never reports 100% until all drawings are approved', () => {
  const cards = toLobbyCards([{ id: 'p', name: 'Test hull', drawingCount: 568, approvedCount: 567 }]);
  assert.equal(cards[0].completion, 99);
  assert.equal(cards[0].status, 'active');
  assert.equal(lobbyTotals(cards).completion, 99);
});

test('LAN HTTP UUID fallback uses random bytes and writes RFC UUID version/variant', () => {
  const fallback = { getRandomValues: (bytes: Uint8Array) => bytes.fill(255) } as unknown as Crypto;
  assert.equal(createClientUuid(fallback), 'ffffffff-ffff-4fff-bfff-ffffffffffff');
  assert.match(createClientUuid(), /^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/);
});

test('out-of-order Tracker responses cannot replace the selected project', async () => {
  const oldRead = projectsApi.loadReviewTracker;
  const waiting = new Map<string, (result: ReviewTrackerData) => void>();
  projectsApi.loadReviewTracker = (id: string) => new Promise(resolve => waiting.set(id, resolve));
  const state: any = { activeProjectId: 'A', _dirtyTrackerDrawingIds: new Set(), data: { projects: [{ id: 'A' }, { id: 'B' }] as Project[] } };
  Object.assign(state, createReviewTrackerSlice((update: any) => Object.assign(state, update), () => state, {} as any));
  try {
    const first = state.loadReviewTracker('A');
    state.activeProjectId = 'B';
    const second = state.loadReviewTracker('B');
    const trackerB = { 'drawing-B': { bob: { done: true } } };
    waiting.get('B')!(trackerB);
    await second;
    waiting.get('A')!({ 'drawing-A': { alice: { done: true } } });
    await first;
    assert.deepEqual(state.reviewTracker, trackerB);
  } finally {
    projectsApi.loadReviewTracker = oldRead;
  }
});
