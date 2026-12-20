import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { loadSchedules } from '../services/api/nbw';
import type { ScheduleSnapshot, ShipMilestone } from '../types';

export const SHIP_MILESTONE_FIELDS = [
  'steelCutting',
  'keelLaying',
  'launching',
  'seaTrial',
  'delivery',
  'contractDelivery',
] as const;

export type ShipMilestoneField = (typeof SHIP_MILESTONE_FIELDS)[number];

export const SHIP_MILESTONE_LABELS: Record<ShipMilestoneField, string> = {
  steelCutting: 'Steel Cutting',
  keelLaying: 'Keel Laying',
  launching: 'Launching',
  seaTrial: 'Sea Trial',
  delivery: 'Delivery',
  contractDelivery: 'Contract Delivery',
};

export const SHIP_CANDIDATE_VALIDITY_MS = 10 * 60 * 1000;

interface ShipScheduleCacheEntry {
  snapshots: ScheduleSnapshot[];
  loadedAt: number;
}

const shipScheduleCache = new Map<string, ShipScheduleCacheEntry>();

function sanitizeSnapshots(value: unknown): ScheduleSnapshot[] {
  if (!Array.isArray(value)) return [];
  return value
    .filter((entry): entry is ScheduleSnapshot => Boolean(entry && typeof entry === 'object' && typeof (entry as ScheduleSnapshot).nbwShipId === 'string'))
    .map(entry => ({
      nbwShipId: entry.nbwShipId,
      ship: entry.ship ? { ...entry.ship } : null,
      syncedAt: entry.syncedAt ?? null,
      stale: Boolean(entry.stale),
      ...(entry.status === 'ok' || entry.status === 'stale' || entry.status === 'not_found' ? { status: entry.status } : {}),
    }));
}

export function cacheShipScheduleSnapshots(projectId: string, snapshots: ScheduleSnapshot[]) {
  const clean = sanitizeSnapshots(snapshots);
  shipScheduleCache.set(projectId, { snapshots: clean, loadedAt: Date.now() });
  return clean;
}

export function clearShipScheduleCache() {
  shipScheduleCache.clear();
}

function readableError(error: unknown, fallback: string) {
  if (error instanceof Error && error.message.trim()) return error.message.trim();
  if (typeof error === 'string' && error.trim()) return error.trim();
  return fallback;
}

export interface ShipScheduleState {
  projectId: string | null;
  snapshots: ScheduleSnapshot[];
  byShipId: Map<string, ScheduleSnapshot>;
  loading: boolean;
  error: string;
  loadedAt: number | null;
  latestSyncedAt: string | null;
  stale: boolean;
  /** Linked ships NB Workbench no longer has; the user should unlink them. */
  missingCount: number;
  refresh: () => void;
}

/**
 * Shared by Config and Activity Report. It loads once when mounted and only
 * reloads on an explicit refresh; the module cache is read at mount, never
 * pushed into another mounted page.
 */
export function useShipSchedules(projectId: string | null): ShipScheduleState {
  const [refreshToken, setRefreshToken] = useState(0);
  const requestSequence = useRef(0);
  const initialProjectId = projectId;
  const initialCache = initialProjectId ? shipScheduleCache.get(initialProjectId) : undefined;
  const [state, setState] = useState<{
    projectId: string | null;
    snapshots: ScheduleSnapshot[];
    loadedAt: number | null;
    loading: boolean;
    error: string;
  }>(() => ({
    projectId: initialProjectId,
    snapshots: initialCache?.snapshots || [],
    loadedAt: initialCache?.loadedAt || null,
    loading: Boolean(initialProjectId),
    error: '',
  }));

  useEffect(() => {
    const sequence = ++requestSequence.current;
    if (!projectId) {
      setState({ projectId: null, snapshots: [], loadedAt: null, loading: false, error: '' });
      return;
    }

    const cached = shipScheduleCache.get(projectId);
    setState(previous => {
      if (previous.projectId === projectId) {
        return { ...previous, loading: true, error: '' };
      }
      return {
        projectId,
        snapshots: cached?.snapshots || [],
        loadedAt: cached?.loadedAt || null,
        loading: true,
        error: '',
      };
    });

    let active = true;
    void loadSchedules(projectId)
      .then(result => {
        if (!active || sequence !== requestSequence.current) return;
        const snapshots = sanitizeSnapshots(result);
        const loadedAt = Date.now();
        shipScheduleCache.set(projectId, { snapshots, loadedAt });
        setState(previous =>
          previous.projectId === projectId
            ? { ...previous, snapshots, loadedAt, loading: false, error: '' }
            : previous
        );
      })
      .catch(error => {
        if (!active || sequence !== requestSequence.current) return;
        setState(previous => {
          if (previous.projectId !== projectId) return previous;
          const fallback = shipScheduleCache.get(projectId);
          return {
            ...previous,
            snapshots: previous.snapshots.length ? previous.snapshots : fallback?.snapshots || [],
            loadedAt: previous.loadedAt ?? fallback?.loadedAt ?? null,
            loading: false,
            error: readableError(error, 'Unable to refresh ship schedules.'),
          };
        });
      });

    return () => {
      active = false;
      if (sequence === requestSequence.current) requestSequence.current++;
    };
  }, [projectId, refreshToken]);

  const visibleState = state.projectId === projectId ? state : {
    projectId,
    snapshots: projectId ? shipScheduleCache.get(projectId)?.snapshots || [] : [],
    loadedAt: projectId ? shipScheduleCache.get(projectId)?.loadedAt ?? null : null,
    loading: Boolean(projectId),
    error: '',
  };

  const byShipId = useMemo(
    () => new Map(visibleState.snapshots.map(snapshot => [snapshot.nbwShipId, snapshot])),
    [visibleState.snapshots]
  );

  const latestSyncedAt = useMemo(() => {
    let latest = '';
    let latestTime = -Infinity;
    for (const snapshot of visibleState.snapshots) {
      if (!snapshot.syncedAt) continue;
      const time = Date.parse(snapshot.syncedAt);
      if (Number.isFinite(time) && time > latestTime) {
        latest = snapshot.syncedAt;
        latestTime = time;
      }
    }
    return latest || null;
  }, [visibleState.snapshots]);

  const refresh = useCallback(() => setRefreshToken(value => value + 1), []);

  return {
    projectId,
    snapshots: visibleState.snapshots,
    byShipId,
    loading: visibleState.loading,
    error: visibleState.error,
    loadedAt: visibleState.loadedAt,
    latestSyncedAt,
    stale: visibleState.snapshots.some(snapshot => snapshot.stale && snapshot.status !== 'not_found'),
    missingCount: visibleState.snapshots.filter(snapshot => snapshot.status === 'not_found').length,
    refresh,
  };
}

export function formatShipDate(value: string | undefined | null, mode: 'long' | 'iso' = 'long') {
  if (!value) return '—';
  const raw = String(value).trim();
  if (!raw) return '—';
  const dateOnly = /^\d{4}-\d{2}-\d{2}/.test(raw);
  const date = dateOnly
    ? new Date(Number(raw.slice(0, 4)), Number(raw.slice(5, 7)) - 1, Number(raw.slice(8, 10)))
    : new Date(raw);
  if (Number.isNaN(date.getTime())) return raw;
  const year = date.getFullYear();
  const month = String(date.getMonth() + 1).padStart(2, '0');
  const day = String(date.getDate()).padStart(2, '0');
  if (mode === 'iso') return `${year}-${month}-${day}`;
  const monthNames = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
  return `${day} ${monthNames[date.getMonth()]} ${year}`;
}

export function formatSyncTime(value: string | null | undefined) {
  if (!value) return 'Never synced';
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return 'Time unavailable';
  const year = date.getFullYear();
  const month = String(date.getMonth() + 1).padStart(2, '0');
  const day = String(date.getDate()).padStart(2, '0');
  const hour = String(date.getHours()).padStart(2, '0');
  const minute = String(date.getMinutes()).padStart(2, '0');
  return `${year}-${month}-${day} ${hour}:${minute}`;
}

export interface ResolvedShipMilestone {
  local: ShipMilestone;
  ship: ShipMilestone;
  linked: boolean;
  scheduleAvailable: boolean;
  scheduleStale: boolean;
  scheduleSyncedAt: string | null;
  /** NB Workbench reports this ship deleted: dates are hidden and the row should be unlinked. */
  scheduleMissing: boolean;
}

export function resolveShipMilestone(
  local: ShipMilestone,
  byShipId: ReadonlyMap<string, ScheduleSnapshot>,
  honorNbwLinks = true
): ResolvedShipMilestone {
  const nbwShipId = local.nbwShipId;
  if (!honorNbwLinks || !nbwShipId) {
    return {
      local,
      ship: local,
      linked: false,
      scheduleAvailable: true,
      scheduleStale: false,
      scheduleSyncedAt: null,
      scheduleMissing: false,
    };
  }

  const schedule = byShipId.get(nbwShipId);
  const scheduleMissing = schedule?.status === 'not_found';
  if (schedule?.ship && !scheduleMissing) {
    return {
      local,
      ship: {
        ...schedule.ship,
        hullNumber: schedule.ship.hullNumber || local.hullNumber,
        nbwShipId,
      },
      linked: true,
      scheduleAvailable: true,
      scheduleStale: Boolean(schedule.stale),
      scheduleSyncedAt: schedule.syncedAt ?? null,
      scheduleMissing: false,
    };
  }

  // Linked rows never fall back to manually entered dates, and a ship NB Workbench
  // deleted never shows its last known dates. The hull labels the row.
  const unavailable: ShipMilestone = { hullNumber: schedule?.ship?.hullNumber || local.hullNumber, nbwShipId };
  for (const field of SHIP_MILESTONE_FIELDS) unavailable[field] = '';
  return {
    local,
    ship: unavailable,
    linked: true,
    scheduleAvailable: false,
    scheduleStale: Boolean(schedule?.stale) && !scheduleMissing,
    scheduleSyncedAt: schedule?.syncedAt ?? null,
    scheduleMissing,
  };
}

export function resolveShipMilestones(
  ships: readonly ShipMilestone[],
  byShipId: ReadonlyMap<string, ScheduleSnapshot>,
  honorNbwLinks = true
) {
  return ships.map(ship => resolveShipMilestone(ship, byShipId, honorNbwLinks));
}

function normalizeMilestoneValue(value: string | undefined | null) {
  const raw = String(value || '').trim();
  if (/^\d{4}-\d{2}-\d{2}/.test(raw)) return raw.slice(0, 10);
  return raw;
}

export function normalizeShipHull(value: string | undefined | null) {
  return String(value || '').replace(/\s+/g, '').toUpperCase().replace(/^H-?/, '');
}

export function shipCandidateIdentity(ship: ShipMilestone) {
  return [
    normalizeShipHull(ship.hullNumber),
    ...SHIP_MILESTONE_FIELDS.map(field => normalizeMilestoneValue(ship[field])),
  ].join('|');
}

export function isCandidateSearchExpired(searchedAt: number | null, now = Date.now()) {
  return !searchedAt || now - searchedAt >= SHIP_CANDIDATE_VALIDITY_MS;
}

export function isIndistinguishableCandidate(candidate: ShipMilestone, candidates: readonly ShipMilestone[]) {
  const identity = shipCandidateIdentity(candidate);
  return candidates.filter(item => shipCandidateIdentity(item) === identity).length > 1;
}

export function candidateConflictIndex(
  candidate: ShipMilestone,
  ships: readonly ShipMilestone[],
  currentIndex: number
) {
  if (!candidate.nbwShipId) return -1;
  return ships.findIndex(
    (ship, index) => index !== currentIndex && Boolean(ship.nbwShipId) && ship.nbwShipId === candidate.nbwShipId
  );
}

export function hullNumberForBinding(local: ShipMilestone, candidate: ShipMilestone) {
  return normalizeShipHull(local.hullNumber) ? local.hullNumber : candidate.hullNumber;
}

export interface CandidateEvaluation {
  selectable: boolean;
  reasons: string[];
  conflictIndex: number;
  indistinguishable: boolean;
  expired: boolean;
}

export function evaluateShipCandidate({
  candidate,
  candidates,
  ships,
  currentIndex,
  searchedAt,
  now = Date.now(),
}: {
  candidate: ShipMilestone;
  candidates: readonly ShipMilestone[];
  ships: readonly ShipMilestone[];
  currentIndex: number;
  searchedAt: number | null;
  now?: number;
}): CandidateEvaluation {
  const reasons: string[] = [];
  const expired = isCandidateSearchExpired(searchedAt, now);
  const indistinguishable = isIndistinguishableCandidate(candidate, candidates);
  const conflictIndex = candidateConflictIndex(candidate, ships, currentIndex);
  const localHull = normalizeShipHull(ships[currentIndex]?.hullNumber);
  const candidateHull = normalizeShipHull(candidate.hullNumber);
  if (!candidate.nbwShipId) reasons.push('Candidate has no NBW ship ID.');
  if (localHull && candidateHull !== localHull) reasons.push('Hull number does not match the local ship.');
  if (expired) reasons.push('Search results have expired. Search again to link this ship.');
  if (conflictIndex >= 0) reasons.push(`Already linked to Ship ${conflictIndex + 1}.`);
  if (indistinguishable) reasons.push('Indistinguishable match: hull number and all six dates are identical.');
  return { selectable: reasons.length === 0, reasons, conflictIndex, indistinguishable, expired };
}

export function milestoneDifferences(local: ShipMilestone, candidate: ShipMilestone) {
  return SHIP_MILESTONE_FIELDS.map(field => ({
    field,
    label: SHIP_MILESTONE_LABELS[field],
    local: local[field] || '',
    remote: candidate[field] || '',
    different: normalizeMilestoneValue(local[field]) !== normalizeMilestoneValue(candidate[field]),
  }));
}
