export interface CustomIdCandidate {
  id: string;
  customId?: string | null;
  drawingNo?: string;
  title?: string;
}

export function normalizeCustomId(value: string | null | undefined): string {
  return String(value ?? '').trim().toLowerCase();
}

export function findDuplicateCustomId<T extends CustomIdCandidate>(
  drawings: readonly T[],
  currentDrawingId: string,
  candidate: string | null | undefined,
): T | null {
  const normalized = normalizeCustomId(candidate);
  if (!normalized) return null;
  for (const drawing of drawings) {
    if (drawing.id !== currentDrawingId && normalizeCustomId(drawing.customId) === normalized) {
      return drawing;
    }
  }
  return null;
}

export function findBulkDuplicateCustomIds(
  existingDrawings: ReadonlyArray<{ customId?: string | null }>,
  incomingRows: ReadonlyArray<{ customId: string }>,
): { duplicateInExisting: string[]; duplicateInBatch: string[] } {
  const existingSet = new Set<string>();
  for (const drawing of existingDrawings) {
    const normalized = normalizeCustomId(drawing.customId);
    if (normalized) existingSet.add(normalized);
  }

  const batchSet = new Set<string>();
  const duplicateInExisting: string[] = [];
  const seenExisting = new Set<string>();
  const duplicateInBatch: string[] = [];
  const seenBatch = new Set<string>();

  for (const row of incomingRows) {
    const raw = String(row.customId ?? '').trim();
    const normalized = normalizeCustomId(raw);
    if (!normalized) continue;
    if (existingSet.has(normalized) && !seenExisting.has(normalized)) {
      seenExisting.add(normalized);
      duplicateInExisting.push(raw);
    }
    if (batchSet.has(normalized)) {
      if (!seenBatch.has(normalized)) {
        seenBatch.add(normalized);
        duplicateInBatch.push(raw);
      }
    } else {
      batchSet.add(normalized);
    }
  }

  return { duplicateInExisting, duplicateInBatch };
}

export type CustomIdCommit<T extends CustomIdCandidate> =
  | { action: 'none' }
  | { action: 'commit'; value: string }
  | { action: 'reject'; conflict: T };

/**
 * Decide what to do with the drawer's ID draft when editing ends (blur / Enter).
 * Keystrokes only touch the draft; the store is written once, with the final value,
 * so a half-typed or conflicting value is never saved.
 */
export function resolveCustomIdCommit<T extends CustomIdCandidate>(
  drawings: readonly T[],
  currentDrawingId: string,
  draft: string | null | undefined,
  stored: string | null | undefined,
): CustomIdCommit<T> {
  const value = String(draft ?? '').trim();
  if (value === String(stored ?? '').trim()) return { action: 'none' };
  const conflict = findDuplicateCustomId(drawings, currentDrawingId, value);
  if (conflict) return { action: 'reject', conflict };
  return { action: 'commit', value };
}

type DirtyBaseEntry = { rev?: string; values: Record<string, unknown> };

/**
 * After the server rejects a save with DUPLICATE_CUSTOM_ID, put each offending drawing's
 * ID back to the value it had before editing and stop tracking that one field, so the rest
 * of the batch can be saved again. A drawing whose original ID is unknown (no base value)
 * keeps its local ID and stays dirty.
 */
export function revertDuplicateCustomIds<
  D extends { id: string; customId?: string | null },
  F extends Record<string, Set<any>>,
  B extends Record<string, DirtyBaseEntry>,
>(
  drawings: readonly D[],
  dirtyIds: ReadonlySet<string>,
  dirtyFields: F,
  dirtyBase: B,
  duplicateDrawingIds: readonly string[],
): { drawings: D[]; dirtyIds: Set<string>; dirtyFields: F; dirtyBase: B; reverted: string[]; unresolved: string[] } {
  const targets = new Set(duplicateDrawingIds);
  const nextIds = new Set(dirtyIds);
  const nextFields = { ...dirtyFields } as F;
  const nextBase = { ...dirtyBase } as B;
  const reverted: string[] = [];
  const unresolved: string[] = [];
  const nextDrawings = drawings.map(drawing => {
    if (!targets.has(drawing.id)) return drawing;
    const entry = nextBase[drawing.id];
    if (!entry || !Object.hasOwn(entry.values, 'customId')) {
      unresolved.push(drawing.id);
      return drawing;
    }
    const original = entry.values.customId;
    const remaining = new Set([...(nextFields[drawing.id] || [])].filter(field => field !== 'customId'));
    if (remaining.size) {
      (nextFields as Record<string, Set<any>>)[drawing.id] = remaining;
      const values = { ...entry.values };
      delete values.customId;
      (nextBase as Record<string, DirtyBaseEntry>)[drawing.id] = { rev: entry.rev, values };
    } else {
      nextIds.delete(drawing.id);
      delete (nextFields as Record<string, Set<any>>)[drawing.id];
      delete (nextBase as Record<string, DirtyBaseEntry>)[drawing.id];
    }
    reverted.push(drawing.id);
    return { ...drawing, customId: original == null ? '' : String(original) };
  });
  return { drawings: nextDrawings, dirtyIds: nextIds, dirtyFields: nextFields, dirtyBase: nextBase, reverted, unresolved };
}
