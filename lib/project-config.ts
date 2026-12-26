import type { ConfigConflict, ProjectConfig } from '../types';

// Per dirty settings key: the value it had when local editing started. A dirty key without an entry
// (restore from backup) is sent without a base and written as is.
export type DirtyConfBase = Partial<Record<keyof ProjectConfig, unknown>>;
// Server merges these per discipline and returns the merged map, which the client then adopts.
export const MERGED_MAP_KEYS: (keyof ProjectConfig)[] = ['disciplineDefaults', 'defaultAssignees'];

const clone = (value: unknown) => value === undefined ? null : JSON.parse(JSON.stringify(value));
const cloneValue = (value: unknown) => value === undefined ? undefined : JSON.parse(JSON.stringify(value));
const rawMap = (value: unknown): Record<string, unknown> => value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : {};
const cloneMap = (value: unknown): Record<string, unknown> => JSON.parse(JSON.stringify(rawMap(value)));
export const sameValue = (a: unknown, b: unknown) => JSON.stringify(a ?? null) === JSON.stringify(b ?? null);

// Per-discipline view matching how the server stores merged maps: blank leads and empty assignee lists
// are absent, and assignee order is not significant.
export function normalizeMergedMap(key: string, value: unknown): Record<string, unknown> {
  const normalized: Record<string, unknown> = {};
  for (const [discipline, entry] of Object.entries(rawMap(value))) {
    if (key === 'disciplineDefaults') { if (entry) normalized[discipline] = String(entry); }
    else if (key === 'defaultAssignees') { if (Array.isArray(entry) && entry.length) normalized[discipline] = entry.map(String).sort(); }
    else normalized[discipline] = entry;
  }
  return normalized;
}

export function sameMergedMap(key: string, a: unknown, b: unknown): boolean {
  const left = normalizeMergedMap(key, a), right = normalizeMergedMap(key, b);
  const disciplines = Object.keys(left);
  return disciplines.length === Object.keys(right).length && disciplines.every(discipline => discipline in right && sameValue(left[discipline], right[discipline]));
}

// Marks the keys an update really changes; the first recorded pre-edit value wins until it is saved.
export function recordConfigEdit(conf: Partial<ProjectConfig>, updates: Partial<ProjectConfig>, keys: Set<keyof ProjectConfig>, base: DirtyConfBase) {
  const nextKeys = new Set(keys);
  const nextBase: DirtyConfBase = { ...base };
  for (const key of Object.keys(updates) as (keyof ProjectConfig)[]) {
    if (sameValue(conf[key], updates[key])) continue;
    if (!nextKeys.has(key)) nextBase[key] = clone(conf[key]);
    nextKeys.add(key);
  }
  return { keys: nextKeys, base: nextBase };
}

// PATCH body part for settings: only the changed keys, plus their pre-edit values.
export function buildConfigPatch(conf: Partial<ProjectConfig>, keys: Set<keyof ProjectConfig>, base: DirtyConfBase) {
  const patch: Partial<ProjectConfig> = {};
  const values: DirtyConfBase = {};
  for (const key of keys) {
    (patch as any)[key] = conf[key] === undefined ? null : conf[key];
    if (key in base) values[key] = base[key];
  }
  return { conf: patch, confBase: Object.keys(values).length ? values : undefined };
}

// 409 on a merged map: adopt the latest server map, drop only the disciplines that conflicted and replay
// the other disciplines this client really changed against its pre-edit baseline (deletions included).
// Untouched disciplines, including ones added or deleted remotely, keep the server value.
export function replayMergedMapOnConflict(key: keyof ProjectConfig, serverMap: unknown, localMap: unknown, preEditBase: unknown, conflictedEntries: ReadonlySet<string>) {
  const base = cloneMap(serverMap);
  const value = cloneMap(serverMap);
  const before = normalizeMergedMap(key, preEditBase);
  const after = normalizeMergedMap(key, localMap);
  const rawLocal = rawMap(localMap);
  for (const discipline of new Set([...Object.keys(before), ...Object.keys(after)])) {
    if (conflictedEntries.has(discipline) || sameValue(before[discipline], after[discipline])) continue;
    if (after[discipline] === undefined) delete value[discipline];
    else value[discipline] = cloneValue(discipline in rawLocal ? rawLocal[discipline] : after[discipline]);
  }
  return { value, base, dirty: !sameMergedMap(key, value, base) };
}

// Successful receipt for a merged map: adopt the server's merged map, then replay only the disciplines
// edited locally after the request was sent. A replayed discipline keeps the value that was sent as its
// baseline, so a concurrent change to that same discipline is still detected on the next save.
export function replayMergedMapAfterAck(key: keyof ProjectConfig, serverMap: unknown, sentMap: unknown, localMap: unknown) {
  const value = cloneMap(serverMap);
  const base = cloneMap(serverMap);
  const sent = normalizeMergedMap(key, sentMap);
  const local = normalizeMergedMap(key, localMap);
  const rawSent = rawMap(sentMap), rawLocal = rawMap(localMap);
  for (const discipline of new Set([...Object.keys(sent), ...Object.keys(local)])) {
    if (sameValue(sent[discipline], local[discipline])) continue;
    if (sent[discipline] === undefined) delete base[discipline];
    else base[discipline] = cloneValue(discipline in rawSent ? rawSent[discipline] : sent[discipline]);
    if (local[discipline] === undefined) delete value[discipline];
    else value[discipline] = cloneValue(discipline in rawLocal ? rawLocal[discipline] : local[discipline]);
  }
  return { value, base, dirty: !sameMergedMap(key, value, serverMap) };
}

// After a 409: every conflicting key (or discipline of a map key) takes the server value, and its base
// becomes the server value, so a remaining local change on other disciplines is re-sent cleanly.
export function applyConfigConflicts(conf: ProjectConfig, conflicts: ConfigConflict[], keys: Set<keyof ProjectConfig>, base: DirtyConfBase) {
  const nextConf: ProjectConfig = { ...conf };
  const nextKeys = new Set(keys);
  const nextBase: DirtyConfBase = { ...base };
  const mergedConflicts = new Map<keyof ProjectConfig, { entries: Set<string>; server: unknown }>();
  for (const conflict of conflicts) {
    const key = conflict.key as keyof ProjectConfig;
    if (conflict.entry !== undefined && MERGED_MAP_KEYS.includes(key)) {
      const group = mergedConflicts.get(key) || { entries: new Set<string>(), server: conflict.current };
      group.entries.add(conflict.entry);
      mergedConflicts.set(key, group);
      continue;
    }
    (nextConf as any)[key] = clone(conflict.current);
    nextBase[key] = clone(conflict.current);
    if (sameValue(nextConf[key], conflict.current)) { nextKeys.delete(key); delete nextBase[key]; }
  }
  for (const [key, group] of mergedConflicts) {
    const rebased = replayMergedMapOnConflict(key, group.server, nextConf[key], base[key], group.entries);
    (nextConf as any)[key] = rebased.value;
    if (rebased.dirty) { nextBase[key] = rebased.base; nextKeys.add(key); }
    else { nextKeys.delete(key); delete nextBase[key]; }
  }
  return { conf: nextConf, keys: nextKeys, base: nextBase };
}

const CONFIG_LABELS: Record<string, string> = {
  reviewers: 'Team Members', displayName: 'Display Name', password: 'Project Password', holidays: 'Holidays', roundACycle: 'Round A Cycle', otherRoundsCycle: 'Other Rounds Cycle',
  autoSyncInterval: 'Auto-Sync Interval', projectSummary: 'Project Summary', disciplineDefaults: 'Discipline Default Reviewers', defaultAssignees: 'Default Discipline Assignees',
};

export const describeConfigConflicts = (conflicts: ConfigConflict[]): string =>
  'project settings (' + [...new Set(conflicts.map(c => (CONFIG_LABELS[c.key] || c.key) + (c.entry ? ' · ' + c.entry : '')))].join(', ') + ')';