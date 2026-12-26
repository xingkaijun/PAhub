import type { Drawing, Project, ReviewTrackerData } from '../types';
import { MAX_SEND_ALL_DRAWINGS, type SendAllRow } from './send-all';

export interface SendAllPayload {
  batchId: string;
  rows: SendAllRow[];
}

export interface SendAllResponse {
  success: true;
  drawings: Drawing[];
  reviewTracker: ReviewTrackerData;
}

export type StoredSendBatch = {
  version: 2;
  projectId: string;
  drawingIds: string[];
  batchId: string;
  rows: SendAllRow[];
  state: 'pending' | 'committed';
  /** KJX user that prepared the batch; keeps another account from replaying or discarding it. */
  actorId?: string;
  /** A pre-protocol committed batch remains eligible for download-only retries. */
  legacy?: true;
};

export interface SendAllValidationFailure {
  ok: false;
  error: string;
}

export type SendAllValidation =
  | { ok: true; rows: SendAllRow[] }
  | SendAllValidationFailure;

const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const nonEmpty = (value: unknown): value is string => typeof value === 'string' && value.trim().length > 0;
/** Project reads return SQLite's 1/0 while client writes use booleans. Accept both true and 1. */
export const isTrackerDone = (value: unknown): boolean => value === true || value === 1;

export function isSendBatchId(value: unknown): value is string {
  return typeof value === 'string' && UUID_PATTERN.test(value);
}

export function isValidSendAllRow(value: unknown): value is SendAllRow {
  if (!value || typeof value !== 'object') return false;
  const row = value as Partial<SendAllRow>;
  return nonEmpty(row.id)
    && nonEmpty(row.rev)
    && nonEmpty(row.currentRound)
    && typeof row.approved === 'boolean';
}

export function isStoredSendBatch(value: unknown, projectId: string): value is StoredSendBatch {
  if (!value || typeof value !== 'object') return false;
  const batch = value as Partial<StoredSendBatch>;
  if (batch.version !== 2 || batch.projectId !== projectId || !isSendBatchId(batch.batchId)) return false;
  if (batch.state !== 'pending' && batch.state !== 'committed') return false;
  if (batch.actorId !== undefined && !nonEmpty(batch.actorId)) return false;
  if (!Array.isArray(batch.rows) || !Array.isArray(batch.drawingIds)) return false;
  if (batch.rows.length < 1 || batch.rows.length > MAX_SEND_ALL_DRAWINGS) return false;
  if (batch.rows.length !== batch.drawingIds.length || !batch.rows.every(isValidSendAllRow)) return false;
  const ids = batch.rows.map(row => row.id);
  if (new Set(ids).size !== ids.length || ids.some((id, index) => batch.drawingIds![index] !== id)) return false;
  return true;
}

/**
 * Reads the current protocol batch format and safe legacy download-only batches.
 * Legacy `needsSave` batches used the old PATCH-then-export flow and must never be resubmitted.
 */
export function readStoredSendBatch(value: unknown, projectId: string): StoredSendBatch | null {
  if (isStoredSendBatch(value, projectId)) return value;
  if (!value || typeof value !== 'object') return null;
  const legacy = value as Record<string, unknown>;
  // A malformed object that declares the new protocol version is not an old download-only batch.
  if (legacy.version !== undefined) return null;
  if (legacy.projectId !== projectId || legacy.needsSave) return null;
  if (!isSendBatchId(legacy.batchId) || !Array.isArray(legacy.drawingIds)) return null;
  const drawingIds = legacy.drawingIds.filter(nonEmpty);
  if (drawingIds.length === 0 || drawingIds.length !== legacy.drawingIds.length) return null;
  if (new Set(drawingIds).size !== drawingIds.length) return null;
  return {
    version: 2,
    projectId,
    drawingIds,
    batchId: legacy.batchId,
    rows: [],
    state: 'committed',
    legacy: true,
  };
}

export function validateSendAllRows(
  project: Pick<Project, 'id' | 'drawings'> | null | undefined,
  tracker: ReviewTrackerData,
  drawingIds: string[],
): SendAllValidation {
  if (!project) return { ok: false, error: 'Project is not available locally.' };
  if (drawingIds.length < 1 || drawingIds.length > MAX_SEND_ALL_DRAWINGS) {
    return { ok: false, error: `Send All accepts between 1 and ${MAX_SEND_ALL_DRAWINGS} drawings per batch.` };
  }
  if (new Set(drawingIds).size !== drawingIds.length) {
    return { ok: false, error: 'Send All drawing list contains duplicate IDs.' };
  }
  const drawings = new Map(project.drawings.map(drawing => [drawing.id, drawing]));
  const rows: SendAllRow[] = [];
  const invalidLabels: string[] = [];
  for (const id of drawingIds) {
    const drawing = drawings.get(id);
    const label = drawing?.customId || id;
    if (!drawing || drawing.status !== 'Reviewing') {
      invalidLabels.push(label);
      continue;
    }
    const rev = nonEmpty(drawing.rev) ? drawing.rev : null;
    const currentRound = nonEmpty(drawing.currentRound) ? drawing.currentRound : null;
    const assignees = Array.isArray(drawing.assignees) ? drawing.assignees : [];
    const validAssignees = assignees.length > 0 && assignees.every(nonEmpty);
    const marks = tracker[id] || {};
    const allSigned = validAssignees && assignees.every(assignee => isTrackerDone(marks[assignee]?.done));
    if (!rev || !currentRound || !validAssignees || !allSigned) {
      invalidLabels.push(label);
      continue;
    }
    rows.push({
      id,
      rev,
      currentRound,
      approved: isTrackerDone(marks.__approved__?.done),
    });
  }
  if (invalidLabels.length > 0) {
    const labels = invalidLabels.slice(0, 5).join(', ');
    const more = invalidLabels.length > 5 ? ` and ${invalidLabels.length - 5} more` : '';
    return { ok: false, error: `Ready state changed or is incomplete for: ${labels}${more}.` };
  }
  return { ok: true, rows };
}

export function sameSendAllRows(left: SendAllRow[], right: SendAllRow[]): boolean {
  return left.length === right.length && left.every((row, index) => {
    const other = right[index];
    return Boolean(other)
      && row.id === other.id
      && row.rev === other.rev
      && row.currentRound === other.currentRound
      && row.approved === other.approved;
  });
}
