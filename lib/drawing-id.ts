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
