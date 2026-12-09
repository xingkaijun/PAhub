import { addDays, endOfDay, endOfWeek, format, parseISO, startOfDay } from 'date-fns';
import type { Drawing, DrawingStatus } from '../types';

const statuses: DrawingStatus[] = ['Pending', 'Reviewing', 'Waiting Reply', 'Approved'];

export function statusTransitionTarget(detail: string): DrawingStatus | null {
  const status = detail.split('|').map(part => part.trim()).find(part => /^Status:/i.test(part));
  const target = status?.match(/^Status:.*?\s*->\s*(.+)$/i)?.[1]?.trim().toLowerCase();
  return statuses.find(value => value.toLowerCase() === target) ?? null;
}

export function reportDateRange(start: string, end: string) {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(start) || !/^\d{4}-\d{2}-\d{2}$/.test(end)) return null;
  const parsedStart = parseISO(start), parsedEnd = parseISO(end);
  if (!Number.isFinite(+parsedStart) || !Number.isFinite(+parsedEnd) || parsedStart > parsedEnd) return null;
  return { start: startOfDay(parsedStart), end: endOfDay(parsedEnd), exclusiveEnd: startOfDay(addDays(parsedEnd, 1)) };
}

export function reportBucket(intervalStart: Date, daily: boolean, rangeStart: Date, rangeEnd: Date) {
  const end = daily ? endOfDay(intervalStart) : endOfWeek(intervalStart, { weekStartsOn: 1 });
  return {
    start: intervalStart < rangeStart ? rangeStart : intervalStart,
    end: end > rangeEnd ? rangeEnd : end,
  };
}

export function historicalTransmittal(drawings: Drawing[], range: { start: Date; end: Date }) {
  return drawings.flatMap(drawing => {
    let latest: { at: Date; status: 'Approved' | 'Waiting Reply'; detail: string } | undefined;
    let ambiguous = false;
    for (const row of drawing.statusHistory || []) {
      const at = parseISO(row.createdAt);
      if (!Number.isFinite(+at) || at < range.start || at > range.end) continue;
      const status = statusTransitionTarget(row.content);
      if (status !== 'Approved' && status !== 'Waiting Reply') continue;
      if (!latest || at > latest.at) {
        latest = { at, status, detail: row.content };
        ambiguous = false;
      } else if (+at === +latest.at && (status !== latest.status || row.content !== latest.detail)) {
        ambiguous = true;
      }
    }
    if (!latest) return [];
    const roundChanges = [...latest.detail.matchAll(/(?:^|\|)\s*Round:\s*[^|]+?\s*->\s*([A-Z]+|\d+)\s*(?=\||$)/gi)];
    const counts = latest.detail.match(/(?:^|\|)\s*Comments:\s*\d+\/\d+\s*->\s*(\d+)\/(\d+)\s*(?=\||$)/i);
    // Only a fact attached to the selected event is a timestamped snapshot.
    return [{
      id: drawing.id, customId: drawing.customId, drawingNo: drawing.drawingNo, title: drawing.title || '',
      time: format(latest.at, 'HH:mm'), status: ambiguous ? null : latest.status,
      round: ambiguous ? null : roundChanges.at(-1)?.[1] ?? null,
      openComments: !ambiguous && counts ? Number(counts[2]) : null,
      totalComments: !ambiguous && counts ? Number(counts[1]) : null,
    }];
  });
}
