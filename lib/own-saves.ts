// Drawings this tab just saved, so its own change events are not shown as "Updated by others".
const WINDOW_MS = 15_000;
type OwnSave = { projectId: string; ids: Set<string>; config: boolean; at: number };
let recent: OwnSave[] = [];

export function noteOwnSave(projectId: string, ids: Iterable<string>, config: boolean, now = Date.now()) {
  recent = recent.filter(s => now - s.at < WINDOW_MS);
  recent.push({ projectId, ids: new Set(ids), config, at: now });
}

/** True when a drawing-changed event most likely came from this tab's own save. */
export function isOwnChange(projectId: string, drawingId: string, fields: string[] = [], now = Date.now()) {
  recent = recent.filter(s => now - s.at < WINDOW_MS);
  return recent.some(s => s.projectId === projectId && (s.ids.has(drawingId) || (s.config && fields.length > 0 && fields.every(f => f === 'project-data'))));
}

export function clearOwnSaves() { recent = []; }
