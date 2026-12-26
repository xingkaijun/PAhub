import type { Drawing, DrawingPatch, Remark, RemarkOps } from '../types';

export type DirtyDrawingFields = Record<string, Set<keyof Drawing>>;
// Per dirty drawing: the server revision and field values the local edit started from.
export type DirtyDrawingBase = Record<string, { rev?: string; values: Partial<Record<keyof Drawing, unknown>> }>;
// Never sent or tracked as edits: identity, server-computed flags and the revision itself.
const UNTRACKED_FIELDS = new Set<string>(['id', 'hasPcf', 'rev']);
export const PCF_MANAGED_FIELDS: (keyof Drawing)[] = ['manualCommentsCount', 'manualOpenCommentsCount', 'currentRound', 'version'];

export function changedDrawingFields(before: Drawing | undefined, after: Drawing): Set<keyof Drawing> {
  return new Set((Object.keys(after) as (keyof Drawing)[]).filter(field => !UNTRACKED_FIELDS.has(field) &&
    JSON.stringify(before?.[field]) !== JSON.stringify(after[field])));
}

export function drawingFieldPatch(drawing: Drawing, fields: Set<keyof Drawing>) {
  const changes: Partial<Drawing> = {};
  for (const field of fields) {
    if (UNTRACKED_FIELDS.has(field) || field === 'currentRound' || (drawing.hasPcf && PCF_MANAGED_FIELDS.includes(field))) continue;
    (changes as any)[field] = drawing[field] === undefined ? null : drawing[field];
  }
  return { id: drawing.id, changes };
}

// Records the pre-edit value of newly dirty fields; the first recorded value wins.
export function recordDrawingBase(base: DirtyDrawingBase, before: Drawing | undefined, fields: Iterable<keyof Drawing>): DirtyDrawingBase {
  if (!before) return base; // new drawing: nothing on the server to conflict with
  const entry = base[before.id] ? { rev: base[before.id].rev, values: { ...base[before.id].values } } : { rev: before.rev, values: {} as DirtyDrawingBase[string]['values'] };
  let changed = !base[before.id];
  for (const field of fields) if (!(field in entry.values)) { entry.values[field] = before[field] === undefined ? null : JSON.parse(JSON.stringify(before[field])); changed = true; }
  return changed ? { ...base, [before.id]: entry } : base;
}

// A dirty drawing whose baseline was recorded before the server confirmed a revision (a create still in
// flight, or its receipt was lost). Sending it as-is would omit baseRev and bypass the server's check.
export const hasUnversionedBase = (base?: DirtyDrawingBase[string]) => !!base && !base.rev;

const sameFieldValue = (a: unknown, b: unknown) => JSON.stringify(a ?? null) === JSON.stringify(b ?? null);

// Read-back comparison for such a drawing: fields the server already holds are settled; fields still
// matching the recorded pre-edit value can keep the server's confirmed revision as baseline; anything
// else was changed on the server too and must be shown for review before writing.
export function recoverDrawingBase(drawing: Drawing, fields: Iterable<keyof Drawing>, base: DirtyDrawingBase[string], server: Drawing) {
  const keep = new Set<keyof Drawing>();
  const conflictFields: { field: keyof Drawing; mine: unknown; theirs: unknown }[] = [];
  const values: Partial<Record<keyof Drawing, unknown>> = {};
  for (const field of Object.keys(drawingFieldPatch(drawing, new Set(fields)).changes) as (keyof Drawing)[]) {
    const mine = drawing[field], theirs = server[field];
    if (sameFieldValue(mine, theirs)) continue;
    if (Object.hasOwn(base.values, field) && sameFieldValue(base.values[field], theirs)) {
      keep.add(field);
      values[field] = theirs === undefined ? null : JSON.parse(JSON.stringify(theirs));
      continue;
    }
    conflictFields.push({ field, mine, theirs });
  }
  return { keep, conflictFields, values };
}

const remarkBase = (r: Remark) => ({ content: r.content ?? '', resolved: !!r.resolved });

export function diffRemarks(before: Remark[], after: Remark[]): RemarkOps {
  const old = new Map(before.map(r => [r.id, r]));
  const now = new Map(after.map(r => [r.id, r]));
  const ops: RemarkOps = {};
  const add = after.filter(r => !old.has(r.id));
  const update = after.filter(r => old.has(r.id) && JSON.stringify(remarkBase(old.get(r.id)!)) !== JSON.stringify(remarkBase(r)))
    .map(r => ({ id: r.id, content: r.content ?? '', resolved: !!r.resolved, base: remarkBase(old.get(r.id)!) }));
  const remove = before.filter(r => !now.has(r.id)).map(r => ({ id: r.id, base: remarkBase(r) }));
  if (add.length) ops.add = add;
  if (update.length) ops.update = update;
  if (remove.length) ops.remove = remove;
  return ops;
}

// Rebase just the user's edits, not their old list, onto the latest drawing.
export function replayRemarkOps(current: Remark[], ops: RemarkOps, mineSnapshot?: Remark[]): Remark[] {
  const rows = new Map(current.map(r => [r.id, r]));
  for (const { id } of ops.remove || []) rows.delete(id);
  for (const change of ops.update || []) {
    const row = rows.get(change.id)
      ?? mineSnapshot?.find(r => r.id === change.id)
      ?? { id: change.id, content: change.content ?? '', createdAt: new Date().toISOString(), resolved: !!change.resolved };
    const updated = { ...row };
    if (change.content !== undefined && change.content !== change.base?.content) updated.content = change.content;
    if (change.resolved !== undefined && change.resolved !== change.base?.resolved) updated.resolved = change.resolved;
    rows.set(updated.id, updated);
  }
  for (const added of ops.add || []) if (!rows.has(added.id)) rows.set(added.id, added);
  return [...rows.values()];
}

// PATCH body for one dirty drawing: changed fields only, plus the revision and
// pre-edit values the server checks them against. Remarks go as id-based ops.
export function buildDrawingPatch(drawing: Drawing, fields: Set<keyof Drawing>, base?: DirtyDrawingBase[string]): DrawingPatch {
  const patch: DrawingPatch = drawingFieldPatch(drawing, fields);
  if (!base?.rev) return patch; // never loaded from the server: plain create/update
  patch.baseRev = base.rev;
  const values: Partial<Drawing> = {};
  for (const field of Object.keys(patch.changes) as (keyof Drawing)[]) if (field in base.values) (values as any)[field] = base.values[field];
  if ('remarks' in patch.changes && Array.isArray(base.values.remarks)) {
    patch.remarkOps = diffRemarks(base.values.remarks as Remark[], drawing.remarks || []);
    delete patch.changes.remarks;
    delete values.remarks;
  }
  if (Object.keys(values).length) patch.base = values;
  return patch;
}
