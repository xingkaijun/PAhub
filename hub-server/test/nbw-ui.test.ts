import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import { build } from 'esbuild';
import { JSDOM } from 'jsdom';
import { mkdir, mkdtemp, rm } from 'node:fs/promises';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

process.env.NODE_ENV = 'development';

const bundleRoot = path.resolve('hub-server/dist');
await mkdir(bundleRoot, { recursive: true });
const tempDir = await mkdtemp(path.join(bundleRoot, 'nbw-ui-'));
after(() => rm(tempDir, { recursive: true, force: true }));

const nbwStub = `
let handler = async () => [];
let searchHandler = async () => [];
let refreshHandler = async () => { throw new Error('offline'); };
const calls = [];
export function __reset() {
  calls.length = 0;
  handler = async () => [];
  searchHandler = async () => [];
  refreshHandler = async () => { throw new Error('offline'); };
}
export function __setHandler(next) { handler = next; }
export function __setSearchHandler(next) { searchHandler = next; }
export function __setRefreshHandler(next) { refreshHandler = next; }
export function __calls() { return [...calls]; }
export function loadSchedules(projectId) {
  calls.push(projectId);
  return Promise.resolve().then(() => handler(projectId));
}
export function searchShips(projectId, hull) { return searchHandler(projectId, hull); }
export function refreshCompanyCalendar() { return refreshHandler(); }
export async function readCompanyCalendar() {}
`;

function stubPlugin() {
  return {
    name: 'nbw-ui-stub',
    setup(builder: any) {
      builder.onResolve({ filter: /\.css$/ }, (args: any) => ({ path: args.path, namespace: 'empty-style' }));
      builder.onLoad({ filter: /.*/, namespace: 'empty-style' }, () => ({ contents: '', loader: 'css' }));
      builder.onResolve({ filter: /services[\\/]api[\\/]nbw$/ }, () => ({ path: 'nbw', namespace: 'nbw-stub' }));
      builder.onLoad({ filter: /.*/, namespace: 'nbw-stub' }, () => ({ contents: nbwStub, loader: 'js' }));
    },
  };
}

async function bundle(contents: string, name: string) {
  const outfile = path.join(tempDir, name + '.mjs');
  await build({
    stdin: { contents, resolveDir: process.cwd(), loader: 'ts' },
    outfile,
    bundle: true,
    platform: 'node',
    format: 'esm',
    packages: 'external',
    plugins: [stubPlugin()],
    define: { 'import.meta.env': JSON.stringify({ MODE: 'hub', VITE_DATA_API_BASE_URL: '/api' }) },
  });
  return pathToFileURL(outfile).href;
}

const ssrUrl = await bundle(`
  export { Settings } from './components/Settings';
  export { ActivityReport } from './components/ActivityReport';
  export { useStore } from './store';
  export { createElement } from 'react';
  export { renderToStaticMarkup } from 'react-dom/server';
  export {
    cacheShipScheduleSnapshots,
    clearShipScheduleCache,
    evaluateShipCandidate,
    hullNumberForBinding,
    milestoneDifferences,
    normalizeShipHull,
    resolveShipMilestone,
  } from './components/useShipSchedules';
  export {
    companyCalendarYears,
    missingCompanyCalendarYears,
  } from './components/CompanyCalendarCard';
`, 'ssr');
const ui = await import(ssrUrl);

const baseReviewers = [
  { id: 'a', name: 'Alice' },
  { id: 'b', name: 'Bob' },
];

function makeProject(overrides: Record<string, unknown> = {}) {
  return {
    id: 'p',
    name: 'Fixture Project',
    drawings: [{ id: 'd1', customId: 'D1', drawingNo: 'D-001', title: 'Hull plan', discipline: 'Hull', assignees: [], status: 'Pending', currentRound: 'A', version: 'A', manualCommentsCount: 0, manualOpenCommentsCount: 0, logs: [], remarks: [], statusHistory: [] }],
    conf: {
      reviewers: baseReviewers,
      disciplineDefaults: { Hull: 'a' },
      defaultAssignees: {},
      holidays: ['2026-01-01'],
      roundACycle: 14,
      otherRoundsCycle: 7,
      projectSummary: {
        shipOwner: 'PG Shipmanagement',
        milestoneUpdateDate: '2026-12-01',
        ships: [],
      },
    },
    ...overrides,
  };
}

function setStore({
  mode = 'kjx',
  role = 'admin',
  companyCalendar,
  project = makeProject(),
}: {
  mode?: 'kjx' | 'legacy';
  role?: 'admin' | 'manager' | 'reviewer' | 'viewer';
  companyCalendar?: Record<string, unknown>;
  project?: Record<string, unknown>;
} = {}) {
  const permissions = role === 'admin'
    ? ['settings.write', 'project.settings', 'team.setup', 'drawing.update', 'view']
    : role === 'manager'
      ? ['project.settings', 'team.setup', 'drawing.update', 'view']
      : ['view'];
  const settings = {
    reviewers: baseReviewers,
    disciplineDefaults: {},
    holidays: ['2026-01-01'],
    roundACycle: 14,
    otherRoundsCycle: 7,
    companyCalendar,
  };
  ui.useStore.setState({
    session: { mode, admin: role === 'admin', permissions, user: { id: role, role } },
    isEditMode: role === 'admin' || role === 'manager',
    activeProjectId: 'p',
    data: {
      ...ui.useStore.getState().data,
      settings,
      projects: [project],
    },
  });
  Object.assign(ui.useStore.getInitialState(), ui.useStore.getState());
}

function renderSettings(options: Parameters<typeof setStore>[0] = {}) {
  setStore(options);
  return new JSDOM(ui.renderToStaticMarkup(ui.createElement(ui.Settings))).window.document;
}

function renderActivity(options: Parameters<typeof setStore>[0] = {}) {
  setStore(options);
  return new JSDOM(ui.renderToStaticMarkup(ui.createElement(ui.ActivityReport))).window.document;
}

const remoteShip = {
  nbwShipId: 'nbw-1',
  hullNumber: 'NBW-REMOTE-100',
  steelCutting: '2026-02-01',
  keelLaying: '2026-03-01',
  launching: '2026-04-01',
  seaTrial: '2026-05-17',
  delivery: '2026-08-01',
  contractDelivery: '2026-09-01',
};

const remoteSnapshot = {
  nbwShipId: 'nbw-1',
  ship: remoteShip,
  syncedAt: '2026-12-20T01:00:00.000Z',
  stale: true,
};

const emptyCompanyCalendar = {
  revision: 1,
  holidays: [],
  workingDays: [],
  syncedAt: null,
  stale: false,
};

test('Config uses the read-only Company Work Calendar only when KJX has a configured calendar', () => {
  const currentYear = new Date().getFullYear();
  const calendar = {
    revision: 17,
    holidays: [{
      id: 'holiday-1',
      name: 'Company Winter Holiday',
      startDate: `${currentYear}-02-15`,
      endDate: `${currentYear}-02-23`,
    }],
    workingDays: [{
      id: 'work-1',
      name: 'Make-up Sunday',
      date: `${currentYear}-02-14`,
    }],
    syncedAt: `${currentYear}-02-01T08:30:00.000Z`,
    stale: false,
  };

  const configured = renderSettings({ mode: 'kjx', role: 'admin', companyCalendar: calendar });
  const configuredHeadings = [...configured.querySelectorAll('h2')].map(node => node.textContent);
  assert.ok(configuredHeadings.includes('Company Work Calendar'));
  assert.equal(configuredHeadings.includes('Public Holidays'), false);
  const text = configured.body.textContent || '';
  assert.match(text, /Revision\s*17/);
  assert.match(text, /Company Winter Holiday/);
  assert.match(text, new RegExp(`${currentYear}-02-15 – ${currentYear}-02-23`));
  assert.match(text, /Make-up Sunday/);
  assert.match(text, new RegExp(`${currentYear}-02-14`));
  assert.match(text, /Refresh calendar/);
  assert.match(text, /Source\s*NB Workbench/);
  const yearSelect = configured.querySelector<HTMLSelectElement>('select[aria-label="Company calendar year"]');
  assert.equal(yearSelect?.value, String(currentYear));
  assert.deepEqual([...yearSelect!.options].map(option => option.value), [String(currentYear)]);
  assert.equal(configured.querySelectorAll('input[type="date"][aria-label="New public holiday"]').length, 0);

  const legacy = renderSettings({ mode: 'legacy', role: 'admin', companyCalendar: calendar });
  const legacyHeadings = [...legacy.querySelectorAll('h2')].map(node => node.textContent);
  assert.ok(legacyHeadings.includes('Public Holidays'));
  assert.equal(legacyHeadings.includes('Company Work Calendar'), false);

  const unconfigured = renderSettings({ mode: 'kjx', role: 'admin' });
  const unconfiguredHeadings = [...unconfigured.querySelectorAll('h2')].map(node => node.textContent);
  assert.ok(unconfiguredHeadings.includes('Public Holidays'));
});

test('Company calendar coverage reports missing years and handles multi-day ranges', () => {
  const calendar = {
    revision: 3,
    holidays: [{ id: 'h', name: 'Range', startDate: '2025-12-30', endDate: '2027-01-02' }],
    workingDays: [],
    syncedAt: null,
    stale: false,
  };
  assert.deepEqual(ui.companyCalendarYears(calendar), [2025, 2026, 2027]);
  assert.deepEqual(ui.missingCompanyCalendarYears(calendar, new Date(2026, 0, 1)), []);
  assert.deepEqual(
    ui.missingCompanyCalendarYears(
      { ...calendar, holidays: [{ ...calendar.holidays[0], startDate: '2025-01-01', endDate: '2025-12-31' }] },
      new Date(2027, 0, 1)
    ),
    [2027]
  );
});

test('Config ship table adds Sea Trial, renders linked snapshots read-only, and gates linking to managers/admins', () => {
  ui.clearShipScheduleCache();
  ui.cacheShipScheduleSnapshots('p', [remoteSnapshot]);
  const project = makeProject({
    conf: {
      ...(makeProject().conf as Record<string, unknown>),
      projectSummary: {
        shipOwner: 'PG Shipmanagement',
        milestoneUpdateDate: '2026-12-01',
        ships: [
          {
            hullNumber: 'LOCAL-H100',
            nbwShipId: 'nbw-1',
            steelCutting: '2026-01-01',
            keelLaying: '2026-01-15',
            launching: '2026-02-01',
            seaTrial: '2026-03-01',
            delivery: '2026-06-01',
            contractDelivery: '2026-07-01',
          },
          {
            hullNumber: 'LOCAL-H200',
            steelCutting: '2026-03-01',
            keelLaying: '2026-04-01',
            launching: '2026-05-01',
            seaTrial: '2026-06-01',
            delivery: '2026-09-01',
            contractDelivery: '2026-10-01',
          },
        ],
      },
    },
  });

  for (const role of ['admin', 'manager'] as const) {
    const doc = renderSettings({ mode: 'kjx', role, project, companyCalendar: emptyCompanyCalendar });
    const headers = [...doc.querySelectorAll('table.paConfigShipTable thead th')].map(node => node.textContent?.trim());
    assert.ok(headers.includes('Sea Trial'));
    assert.ok(headers.includes('Contract Delivery'));
    assert.ok((doc.body.textContent || '').includes('NBW-REMOTE-100'));
    assert.ok((doc.body.textContent || '').includes('2026-05-17'));
    assert.equal((doc.body.textContent || '').includes('2026-03-01'), true, 'the unlinked second ship keeps its local Sea Trial date');
    assert.equal(doc.querySelector('input[aria-label="Ship 1 Sea Trial"]'), null);
    assert.ok(doc.querySelector('button[aria-label="Unlink ship 1"]'));
    assert.ok(doc.querySelector('button[aria-label="Link ship 2 to NBW"]'));
    assert.match(doc.body.textContent || '', /marked stale/i);
  }

  const reviewer = renderSettings({ mode: 'kjx', role: 'reviewer', project, companyCalendar: emptyCompanyCalendar });
  assert.equal(reviewer.querySelector('button[aria-label^="Link ship"]'), null);
  assert.equal(reviewer.querySelector('button[aria-label^="Unlink ship"]'), null);

  const noCalendar = renderSettings({ mode: 'kjx', role: 'admin', project });
  assert.equal(noCalendar.querySelector('button[aria-label="Link ship 2 to NBW"]'), null);
  assert.equal(noCalendar.body.textContent?.includes('Refresh schedules'), false);

  const legacy = renderSettings({ mode: 'legacy', role: 'admin', project, companyCalendar: emptyCompanyCalendar });
  const legacySeaTrial = legacy.querySelector<HTMLInputElement>('input[aria-label="Ship 1 Sea Trial"]');
  assert.equal(legacySeaTrial?.value, '2026-03-01');
  assert.equal(legacy.body.textContent?.includes('Refresh schedules'), false);
});

test('a linked ship never falls back to local manual dates when its snapshot is missing', () => {
  const local = {
    hullNumber: 'LOCAL-H1',
    nbwShipId: 'nbw-missing',
    steelCutting: '2026-01-01',
    keelLaying: '2026-02-01',
    launching: '2026-03-01',
    seaTrial: '2026-04-01',
    delivery: '2026-05-01',
    contractDelivery: '2026-06-01',
  };
  const resolved = ui.resolveShipMilestone(local, new Map());
  assert.equal(resolved.linked, true);
  assert.equal(resolved.scheduleAvailable, false);
  assert.equal(resolved.ship.hullNumber, 'LOCAL-H1');
  assert.equal(resolved.ship.steelCutting, '');
  assert.equal(resolved.ship.seaTrial, '');
  assert.equal(resolved.ship.contractDelivery, '');

  const remote = ui.resolveShipMilestone(local, new Map([['nbw-missing', remoteSnapshot]]));
  assert.equal(remote.ship.hullNumber, 'NBW-REMOTE-100');
  assert.equal(remote.ship.seaTrial, '2026-05-17');
  assert.equal(remote.scheduleStale, true);
});

test('M4: a ship NB Workbench deleted shows no stale dates and asks to unlink', () => {
  const local = { hullNumber: 'LOCAL-H1', nbwShipId: 'nbw-1', delivery: '2026-05-01' };
  const deleted = ui.resolveShipMilestone(local, new Map([['nbw-1', { ...remoteSnapshot, status: 'not_found' }]]));
  assert.equal(deleted.scheduleMissing, true);
  assert.equal(deleted.scheduleAvailable, false);
  assert.equal(deleted.scheduleStale, false);
  assert.equal(deleted.ship.hullNumber, 'NBW-REMOTE-100');
  assert.equal(deleted.ship.delivery, '');
  assert.equal(deleted.ship.seaTrial, '');
  assert.equal(ui.resolveShipMilestone(local, new Map([['nbw-1', remoteSnapshot]])).scheduleMissing, false);
});

test('candidate validation blocks indefinite matches, duplicate bindings, and expired searches', () => {
  const local = {
    hullNumber: 'H300',
    steelCutting: '2026-01-01',
    keelLaying: '2026-02-01',
    launching: '2026-03-01',
    seaTrial: '2026-04-01',
    delivery: '2026-05-01',
    contractDelivery: '2026-06-01',
  };
  const duplicateA = { ...local, nbwShipId: 'a' };
  const duplicateB = { ...local, nbwShipId: 'b' };
  const indefinite = ui.evaluateShipCandidate({
    candidate: duplicateA,
    candidates: [duplicateA, duplicateB],
    ships: [local],
    currentIndex: 0,
    searchedAt: 1000,
    now: 1001,
  });
  assert.equal(indefinite.selectable, false);
  assert.equal(indefinite.indistinguishable, true);

  const distinct = { ...local, hullNumber: ' H300 ', seaTrial: '2026-04-02', nbwShipId: 'c' };
  const withinWindow = ui.evaluateShipCandidate({
    candidate: distinct,
    candidates: [distinct],
    ships: [local],
    currentIndex: 0,
    searchedAt: 1000,
    now: 1000 + 600000 - 1,
  });
  assert.equal(withinWindow.selectable, true);

  const expired = ui.evaluateShipCandidate({
    candidate: distinct,
    candidates: [distinct],
    ships: [local],
    currentIndex: 0,
    searchedAt: 1000,
    now: 1000 + 600000,
  });
  assert.equal(expired.selectable, false);
  assert.equal(expired.expired, true);

  const alreadyBound = ui.evaluateShipCandidate({
    candidate: distinct,
    candidates: [distinct],
    ships: [local, { hullNumber: 'H400', nbwShipId: 'c' }],
    currentIndex: 0,
    searchedAt: 1000,
    now: 1001,
  });
  assert.equal(alreadyBound.selectable, false);
  assert.equal(alreadyBound.conflictIndex, 1);

  assert.equal(ui.normalizeShipHull(' h- 12 34 '), '1234');
  assert.equal(ui.normalizeShipHull('H1234'), '1234');

  const mismatch = ui.evaluateShipCandidate({
    candidate: { ...distinct, hullNumber: 'H900', nbwShipId: 'd' },
    candidates: [{ ...distinct, hullNumber: 'H900', nbwShipId: 'd' }],
    ships: [local],
    currentIndex: 0,
    searchedAt: 1000,
    now: 1001,
  });
  assert.equal(mismatch.selectable, false);
  assert.ok(mismatch.reasons.some((reason: string) => /does not match/i.test(reason)));

  const emptyLocal = { ...local, hullNumber: '  ' };
  const emptyLocalCandidate = { ...distinct, hullNumber: 'H-300', nbwShipId: 'e' };
  const emptyCanSelect = ui.evaluateShipCandidate({
    candidate: emptyLocalCandidate,
    candidates: [emptyLocalCandidate],
    ships: [emptyLocal],
    currentIndex: 0,
    searchedAt: 1000,
    now: 1001,
  });
  assert.equal(emptyCanSelect.selectable, true);
  assert.equal(ui.hullNumberForBinding(emptyLocal, emptyLocalCandidate), 'H-300');
  assert.equal(ui.hullNumberForBinding(local, distinct), 'H300');

  const differences = ui.milestoneDifferences(local, distinct);
  assert.equal(differences.find((row: any) => row.field === 'seaTrial')?.different, true);
});

test('Activity Report uses linked schedules, adds Sea Trial to the table, and keeps schedule status separate', () => {
  ui.clearShipScheduleCache();
  ui.cacheShipScheduleSnapshots('p', [remoteSnapshot]);
  const project = makeProject({
    conf: {
      ...(makeProject().conf as Record<string, unknown>),
      projectSummary: {
        shipOwner: 'PG Shipmanagement',
        milestoneUpdateDate: '2026-12-01',
        ships: [{
          hullNumber: 'LOCAL-H100',
          nbwShipId: 'nbw-1',
          steelCutting: '2026-01-01',
          keelLaying: '2026-01-15',
          launching: '2026-02-01',
          seaTrial: '2026-03-01',
          delivery: '2026-06-01',
          contractDelivery: '2026-07-01',
        }],
      },
    },
  });
  const doc = renderActivity({ mode: 'kjx', role: 'admin', project, companyCalendar: emptyCompanyCalendar });
  const table = doc.querySelector('table.paReportShipTable');
  assert.ok(table);
  const headers = [...table.querySelectorAll('thead th')].map(node => node.textContent?.trim());
  assert.deepEqual(headers, [
    'Hull No.',
    'Steel Cutting',
    'Keel Laying',
    'Launching',
    'Sea Trial',
    'Delivery',
    'Ctr. Delivery',
  ]);
  const text = doc.body.textContent || '';
  assert.match(text, /NBW-REMOTE-100/);
  assert.match(text, /17 May 2026/);
  assert.doesNotMatch(text, /01 Jan 2026/);
  assert.match(text, /marked stale/i);
  assert.match(text, /2026\/12\/01/);
  const scheduleButton = [...doc.querySelectorAll('button')].find(button =>
    /refresh(?:ing)? schedules/i.test(button.textContent || '')
  );
  assert.ok(scheduleButton);
  assert.match(scheduleButton.getAttribute('title') || '', /ship schedule/i);
});

test('M4: Activity Report marks a deleted NBW ship and hides its last known dates', () => {
  ui.clearShipScheduleCache();
  ui.cacheShipScheduleSnapshots('p', [{ ...remoteSnapshot, status: 'not_found' }]);
  const project = makeProject({
    conf: {
      ...(makeProject().conf as Record<string, unknown>),
      projectSummary: { shipOwner: 'Owner', ships: [{ hullNumber: 'LOCAL-H100', nbwShipId: 'nbw-1', delivery: '2026-06-01' }] },
    },
  });
  const doc = renderActivity({ mode: 'kjx', role: 'admin', project, companyCalendar: emptyCompanyCalendar });
  const text = doc.body.textContent || '';
  assert.match(text, /NBW · Deleted/);
  assert.match(text, /deleted in NB Workbench/);
  assert.doesNotMatch(text, /17 May 2026/);
  assert.doesNotMatch(text, /01 Jun 2026/);
  assert.doesNotMatch(text, /marked stale/i);
  ui.clearShipScheduleCache();
});

const hookUrl = await bundle(`
  export { useShipSchedules, cacheShipScheduleSnapshots, clearShipScheduleCache } from './components/useShipSchedules';
  export { CompanyCalendarCard } from './components/CompanyCalendarCard';
  export { ShipLinkDialog } from './components/ShipLinkDialog';
  export { __calls, __reset, __setHandler, __setRefreshHandler, __setSearchHandler } from './services/api/nbw';
  export { act, createElement } from 'react';
  export { createRoot } from 'react-dom/client';
`, 'hook');

const dom = new JSDOM('<!doctype html><html><body><div id="root"></div></body></html>', { url: 'http://localhost/' });
Object.assign(globalThis, {
  window: dom.window,
  document: dom.window.document,
  HTMLElement: dom.window.HTMLElement,
  Node: dom.window.Node,
  MutationObserver: dom.window.MutationObserver,
  requestAnimationFrame: (callback: FrameRequestCallback) => setTimeout(() => callback(Date.now()), 0),
  cancelAnimationFrame: (handle: number) => clearTimeout(handle),
});
Object.defineProperty(globalThis, 'navigator', { value: dom.window.navigator, configurable: true });
(globalThis as any).IS_REACT_ACT_ENVIRONMENT = true;

const hookUi = await import(hookUrl);

const snapshot = (nbwShipId: string, date = '2026-05-17') => ({
  nbwShipId,
  ship: {
    nbwShipId,
    hullNumber: nbwShipId.toUpperCase(),
    steelCutting: '2026-01-01',
    keelLaying: '2026-02-01',
    launching: '2026-03-01',
    seaTrial: date,
    delivery: '2026-08-01',
    contractDelivery: '2026-09-01',
  },
  syncedAt: '2026-12-20T01:00:00.000Z',
  stale: false,
});

function Probe({ projectId }: { projectId: string | null }) {
  const state = hookUi.useShipSchedules(projectId);
  return hookUi.createElement(
    'div',
    null,
    hookUi.createElement('pre', { id: 'state' }, JSON.stringify({
      projectId: state.projectId,
      ids: state.snapshots.map((item: any) => item.nbwShipId),
      dates: state.snapshots.map((item: any) => item.ship?.seaTrial || ''),
      loading: state.loading,
      error: state.error,
      stale: state.stale,
    })),
    hookUi.createElement('button', { id: 'refresh', onClick: state.refresh }, 'refresh')
  );
}

const settle = () => hookUi.act(async () => { await new Promise(resolve => setTimeout(resolve, 0)); });
const stateOf = () => JSON.parse(document.querySelector('#state')!.textContent || '{}');

test('shared schedule hook loads once, refreshes manually, and never pushes external cache changes into a mounted page', async () => {
  hookUi.clearShipScheduleCache();
  hookUi.__reset();
  hookUi.__setHandler(async () => [snapshot('internal', '2026-05-17')]);
  const root = hookUi.createRoot(document.querySelector('#root')!);
  await hookUi.act(async () => { root.render(hookUi.createElement(Probe, { projectId: 'p1' })); });
  await settle();
  assert.deepEqual(hookUi.__calls(), ['p1']);
  assert.deepEqual(stateOf().ids, ['internal']);

  hookUi.cacheShipScheduleSnapshots('p1', [snapshot('external', '2026-06-01')]);
  await settle();
  assert.deepEqual(stateOf().ids, ['internal'], 'an already mounted page is not refreshed by another page cache write');
  assert.deepEqual(hookUi.__calls(), ['p1'], 'no polling request is issued');

  hookUi.__setHandler(async () => [snapshot('refreshed', '2026-07-01')]);
  await hookUi.act(async () => {
    document.querySelector<HTMLButtonElement>('#refresh')!.click();
    await new Promise(resolve => setTimeout(resolve, 0));
  });
  await settle();
  assert.deepEqual(hookUi.__calls(), ['p1', 'p1']);
  assert.deepEqual(stateOf().ids, ['refreshed']);
  await hookUi.act(async () => root.unmount());
});

test('shared schedule hook retains cached snapshots and exposes a warning when refresh fails', async () => {
  hookUi.clearShipScheduleCache();
  hookUi.__reset();
  hookUi.cacheShipScheduleSnapshots('p-fail', [snapshot('cached')]);
  hookUi.__setHandler(async () => { throw new Error('schedule service offline'); });
  const root = hookUi.createRoot(document.querySelector('#root')!);
  await hookUi.act(async () => { root.render(hookUi.createElement(Probe, { projectId: 'p-fail' })); });
  await settle();
  assert.deepEqual(stateOf().ids, ['cached']);
  assert.equal(stateOf().loading, false);
  assert.match(stateOf().error, /schedule service offline/);
  await hookUi.act(async () => root.unmount());
});

test('shared schedule hook ignores a late response from the previously selected project', async () => {
  hookUi.clearShipScheduleCache();
  hookUi.__reset();
  let resolveFirst: ((value: any[]) => void) | null = null;
  hookUi.__setHandler((projectId: string) => {
    if (projectId === 'p-a') return new Promise(resolve => { resolveFirst = resolve; });
    return Promise.resolve([snapshot('from-b')]);
  });
  const root = hookUi.createRoot(document.querySelector('#root')!);
  await hookUi.act(async () => { root.render(hookUi.createElement(Probe, { projectId: 'p-a' })); });
  await settle();
  await hookUi.act(async () => { root.render(hookUi.createElement(Probe, { projectId: 'p-b' })); });
  await settle();
  assert.deepEqual(stateOf().ids, ['from-b']);

  await hookUi.act(async () => {
    resolveFirst?.([snapshot('late-a')]);
    await new Promise(resolve => setTimeout(resolve, 0));
  });
  await settle();
  assert.deepEqual(stateOf().ids, ['from-b']);
  assert.equal(stateOf().projectId, 'p-b');
  await hookUi.act(async () => root.unmount());
});
