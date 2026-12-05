import React, { memo, useState } from 'react';
import { ChevronDown, Clock, Trash2 } from 'lucide-react';
import { differenceInCalendarDays, isAfter } from 'date-fns';
import { apiClient } from '../services/api/apiClient';
import { pcfApi } from '../services/api/pcfApi';
import { confirmAndDeleteDrawing } from '../lib/drawing-delete';
import { Drawing, DrawingStatus } from '../types';
import { useStore } from '../store';
import { assigneeChecked, displayedAssignees, toggleAssignee } from '../lib/assignee-display';
import { safeFormatDate, toValidDate } from '../lib/date';
import { useToast } from './nbins/Toast';

interface DrawingRowProps {
  drawing: Drawing;
  activeProjectId: string;
  isExpanded: boolean;
  onToggleExpand: (id: string) => void;
  updateDrawing: (id: string, updates: Partial<Drawing>) => void;
  deleteDrawing: (id: string) => void;
  toggleRemarkStatus: (drawingId: string, remarkId: string) => void;
  reviewers: (string | { id: string; name: string })[];
  derivedDisciplines: string[];
  isSelected?: boolean;
  isFlashing?: boolean;
  isCheckedRow?: boolean;
  onToggleSelectRow?: (id: string) => void;
  onOpenDrawer?: (id: string) => void;
  isReady?: boolean;
}

const STATUS_BADGE_MAP: Record<DrawingStatus, string> = {
  Pending: 'statusBadge--neutral',
  Reviewing: 'statusBadge--warn',
  'Waiting Reply': 'statusBadge--info',
  Approved: 'statusBadge--success',
};

const EMPTY_PILL = <span className="paMetricPill paMetricPill--muted">—</span>;

function getInitials(name: string): string {
  const parts = name.trim().split(/\s+/).filter(Boolean);
  if (parts.length === 0) return '?';
  if (parts.length === 1) return parts[0].slice(0, 2).toUpperCase();
  return (parts[0][0] + parts[parts.length - 1][0]).toUpperCase();
}

const StatusBadge = ({
  drawing,
  onStatusChange,
  disabled,
  readOnly = false,
}: {
  drawing: Drawing;
  onStatusChange: (s: DrawingStatus) => void;
  disabled: boolean;
  readOnly?: boolean;
}) => {
  const reviewDeadline = toValidDate(drawing.reviewDeadline);
  const isOverdue = drawing.status === 'Reviewing' && !!reviewDeadline && isAfter(new Date(), reviewDeadline);

  return (
    <div className="paStatusSelectWrap" title={`Manual Status: ${drawing.status}`}>
      <span className={`statusBadge ${isOverdue ? 'statusBadge--danger' : STATUS_BADGE_MAP[drawing.status]}`}>
        {drawing.status}
      </span>
      {isOverdue && <span className="paOverdueHint">OVERDUE</span>}
      {!readOnly && (
        <select
          disabled={disabled}
          aria-label={`Change status for ${drawing.customId}`}
          value={drawing.status}
          onChange={e => onStatusChange(e.target.value as DrawingStatus)}
        >
          {(['Pending', 'Reviewing', 'Waiting Reply', 'Approved'] as const).map(s => (
            <option key={s} value={s}>
              {s}
            </option>
          ))}
        </select>
      )}
    </div>
  );
};

// Cells are narrow: show at most this many circles, the last one a +N counter.
const MAX_AVATARS = 3;

const MultiAssigneeDropdown = ({
  drawing,
  reviewers,
  onUpdate,
  disabled,
  kjx,
  readOnly = false,
}: {
  drawing: Drawing;
  reviewers: (string | { id: string; name: string })[];
  onUpdate: (ids: string[]) => void;
  disabled: boolean;
  kjx: boolean;
  readOnly?: boolean;
}) => {
  const [open, setOpen] = useState(false);
  const getRevId = (r: string | { id: string; name: string }) => (typeof r === 'string' ? r : r.id);
  const getRevName = (r: string | { id: string; name: string }) => (typeof r === 'string' ? r : r.name);

  const toggle = (r: string | { id: string; name: string }) => {
    if (readOnly) return;
    if (kjx) {
      onUpdate(toggleAssignee(drawing.assignees || [], r, reviewers));
      return;
    }
    const val = getRevName(r);
    const current = drawing.assignees || [];
    const next = current.includes(val) ? current.filter(n => n !== val) : [...current, val];
    onUpdate(next);
  };

  const resolvedList = kjx
    ? displayedAssignees(drawing.assignees || [], reviewers)
    : (drawing.assignees || []).map(a => ({ id: a, name: a }));

  const avatars = (
    <div className="paAvatarGroup" title={resolvedList.map(p => p.name).join(', ') || undefined}>
      {resolvedList.slice(0, resolvedList.length > MAX_AVATARS ? MAX_AVATARS - 1 : MAX_AVATARS).map(person => (
        <span key={person.id} className="paAvatar" title={person.name} aria-label={person.name}>
          {getInitials(person.name)}
        </span>
      ))}
      {resolvedList.length > MAX_AVATARS && (
        <span className="paAvatar paAvatarMore" aria-label={`${resolvedList.length - MAX_AVATARS + 1} more`}>
          +{resolvedList.length - MAX_AVATARS + 1}
        </span>
      )}
      {resolvedList.length === 0 && <span className="paAvatarUnset">Unset</span>}
    </div>
  );

  if (readOnly) {
    return (
      <div data-assignee-display="readonly" className="paAssigneeReadonly">
        {avatars}
        <ChevronDown size={10} style={{ color: 'var(--nb-muted-1)', flexShrink: 0 }} />
      </div>
    );
  }

  return (
    <div className="paAssigneeCell no-print">
      <button
        type="button"
        disabled={disabled}
        className="paAssigneeTrigger"
        onClick={() => setOpen(prev => !prev)}
        aria-expanded={open}
        aria-label={`Assign reviewers for ${drawing.customId}`}
      >
        {avatars}
        <ChevronDown size={10} style={{ color: 'var(--nb-muted-1)', flexShrink: 0 }} />
      </button>

      {open && (
        <>
          <div className="paAssigneeBackdrop" onClick={() => setOpen(false)} />
          <div className="paAssigneePopover">
            <div className="paAssigneePopoverHead">Reviewers</div>
            {reviewers.map(r => {
              const id = getRevId(r);
              const name = getRevName(r);
              return (
                <label key={id} className="paAssigneeOption">
                  <input
                    type="checkbox"
                    className="nbCheckbox"
                    checked={kjx ? assigneeChecked(drawing.assignees, r, reviewers) : drawing.assignees.includes(name)}
                    onChange={() => toggle(r)}
                  />
                  <span>{name}</span>
                </label>
              );
            })}
          </div>
        </>
      )}
    </div>
  );
};

export const DrawingRow = memo(
  ({
    drawing,
    activeProjectId,
    isExpanded,
    onToggleExpand,
    updateDrawing,
    deleteDrawing,
    reviewers,
    derivedDisciplines,
    isSelected = false,
    isFlashing = false,
    isCheckedRow = false,
    onToggleSelectRow,
    onOpenDrawer,
    isReady = false,
  }: DrawingRowProps) => {
    const toast = useToast();
    const { isEditMode } = useStore();
    const canDelete = useStore(state => state.can('drawing.void'));
    const kjx = useStore(state => state.session?.mode === 'kjx');
    const canWrite = useStore(state => state.session?.mode !== 'kjx' || state.can('drawing.update'));
    const pcfOnline = useStore(s => s.pcfPresence[drawing.id] || 0);

    const openRemarks = (drawing.remarks || []).filter(r => !r.resolved);
    const liveOpenRemarkCount = openRemarks.length;
    const remarkTone =
      liveOpenRemarkCount === 0
        ? null
        : openRemarks.some(r => r.content.toLowerCase().includes('#urgent'))
          ? 'urgent'
          : openRemarks.some(r => r.content.toLowerCase().includes('#hold'))
            ? 'hold'
            : openRemarks.some(r => r.content.startsWith('#'))
              ? 'tag'
              : 'note';

    const reviewDeadline = toValidDate(drawing.reviewDeadline);
    const deadlineDays = reviewDeadline ? differenceInCalendarDays(reviewDeadline, new Date()) : null;
    const isOverdue = drawing.status === 'Reviewing' && !!reviewDeadline && isAfter(new Date(), reviewDeadline);

    const pcfManaged = drawing.hasPcf === true;
    const pcfManagedTitle = pcfManaged ? 'Managed by the PCF' : undefined;

    const statusChanges = (drawing.statusHistory || []).filter(h => h.content.includes('Status:'));
    const lastChange = statusChanges.length > 0 ? statusChanges[statusChanges.length - 1] : null;
    const lastChangeLabel = lastChange ? safeFormatDate(lastChange.createdAt, 'MM-dd', '') : '';
    const lastChangeFull = lastChange ? safeFormatDate(lastChange.createdAt, 'yyyy-MM-dd HH:mm', '') : '';
    const lastChangeDate = lastChange ? toValidDate(lastChange.createdAt) : null;
    const waitDays =
      drawing.status !== 'Approved' && lastChangeDate
        ? differenceInCalendarDays(new Date(), lastChangeDate)
        : null;

    const disciplineOptions = derivedDisciplines.includes(drawing.discipline)
      ? derivedDisciplines
      : [drawing.discipline, ...derivedDisciplines].filter(Boolean);

    const stop = (e: React.MouseEvent) => e.stopPropagation();

    const rowSelected = isSelected || isExpanded;

    return (
      <tr
        className={`record-row${rowSelected ? ' isSelected' : ''}${isFlashing ? ' isFlashing' : ''}`}
        onClick={() => (onOpenDrawer ? onOpenDrawer(drawing.id) : onToggleExpand(drawing.id))}
        tabIndex={onOpenDrawer ? 0 : undefined}
        onKeyDown={event => {
          if (!onOpenDrawer || event.target !== event.currentTarget || (event.key !== 'Enter' && event.key !== ' ')) return;
          event.preventDefault();
          onOpenDrawer(drawing.id);
        }}
      >
        <td className="cellCheckbox" onClick={stop}>
          <input
            type="checkbox"
            className="nbCheckbox"
            checked={isCheckedRow}
            onChange={() => onToggleSelectRow?.(drawing.id)}
            aria-label={`Select ${drawing.customId}`}
          />
        </td>

        <td>
          <span className="paIdCell">
            {remarkTone && (
              <span
                className={`paRemarkDot paRemarkDot--${remarkTone}`}
                title="Has unresolved internal remarks"
              />
            )}
            <span className="paIdText" title={drawing.customId}>{drawing.customId}</span>
          </span>
        </td>

        <td>
          <span className="paCodeLink">{drawing.drawingNo}</span>
        </td>

        <td className="paColVer" onClick={stop}>
          {!canWrite ? (
            <span className="paChipCode">{drawing.version || '—'}</span>
          ) : (
            <input
              type="text"
              className="paTableInput"
              disabled={!isEditMode}
              readOnly={pcfManaged}
              title={pcfManagedTitle}
              value={drawing.version}
              onChange={e => updateDrawing(drawing.id, { version: e.target.value })}
              aria-label={`Version for ${drawing.customId}`}
            />
          )}
        </td>

        <td className="paColRd">
          <span className="paRoundVal" title={pcfManagedTitle}>
            {drawing.currentRound}
          </span>
        </td>

        <td onClick={stop}>
          {!canWrite ? (
            <span className="paDiscTag" title={drawing.discipline}>
              {drawing.discipline}
            </span>
          ) : (
            <select
              className="paTableSelect"
              disabled={!isEditMode}
              value={drawing.discipline}
              onChange={e => updateDrawing(drawing.id, { discipline: e.target.value })}
              aria-label={`Discipline for ${drawing.customId}`}
            >
              {disciplineOptions.map(d => (
                <option key={d} value={d}>
                  {d}
                </option>
              ))}
            </select>
          )}
        </td>

        <td className="cellPrimary" title={drawing.title}>
          <div className="paTitleCell">
            {import.meta.env.MODE === 'hub' ? (
              <a
                href={'/pcf/' + encodeURIComponent(activeProjectId) + '/' + encodeURIComponent(drawing.id)}
                target="_blank"
                rel="noopener noreferrer"
                className="paTitleLink"
                onClick={async e => {
                  e.stopPropagation();
                  if (!apiClient.hasToken()) return;
                  e.preventDefault();
                  const href = e.currentTarget.href;
                  const tab = window.open('about:blank', '_blank');
                  try {
                    await pcfApi.ensureSession(activeProjectId, drawing.id);
                    if (tab) {
                      tab.opener = null;
                      tab.location.href = href;
                    } else {
                      window.location.href = href;
                    }
                  } catch (error) {
                    tab?.close();
                    toast.error(error, 'Failed to open PCF viewer');
                  }
                }}
              >
                {drawing.title || drawing.drawingNo}
              </a>
            ) : (
              <span className="paTitleText">{drawing.title || drawing.drawingNo}</span>
            )}
            {pcfOnline > 0 && (
              <span
                className="paPcfDot"
                title={pcfOnline + (pcfOnline === 1 ? ' person is' : ' people are') + ' editing this PCF online'}
              >
                ● {pcfOnline}
              </span>
            )}
            {isReady && <span className="nbTag nbTag--accent">Ready</span>}
          </div>
        </td>

        <td className="paColDate" title={lastChangeFull}>
          {lastChangeLabel ? (
            <span className="nbMono" style={{ fontSize: 11, color: 'var(--nb-muted-1)' }}>
              {lastChangeLabel}
            </span>
          ) : (
            EMPTY_PILL
          )}
        </td>

        <td className="paColWait">
          {waitDays !== null ? (
            <span
              className={`paMetricPill ${
                waitDays >= 14
                  ? 'paMetricPill--danger'
                  : waitDays >= 7
                    ? 'paMetricPill--warn'
                    : 'paMetricPill--muted'
              }`}
            >
              {waitDays}d
            </span>
          ) : (
            EMPTY_PILL
          )}
        </td>

        <td onClick={stop}>
          {reviewDeadline ? (
            <span
              className={`paDeadlineText${isOverdue ? ' isOverdue' : ''}`}
              title="Click to log deadline debug details to browser console"
              style={{ cursor: 'help' }}
              onClick={() => {
                const statusHistory = drawing.statusHistory || [];
                const latestReviewingLog = [...statusHistory]
                  .reverse()
                  .find(log => log.content.includes('Status:') && log.content.includes('-> Reviewing'));
                console.group(`Deadline Debug: ${drawing.customId} - ${drawing.drawingNo}`);
                console.log('Status:', drawing.status, 'Round:', drawing.currentRound, 'Deadline:', drawing.reviewDeadline);
                if (latestReviewingLog) {
                  console.log('Latest Reviewing transition:', latestReviewingLog.createdAt, latestReviewingLog.content);
                }
                console.groupEnd();
              }}
            >
              <Clock size={11} />
              {safeFormatDate(reviewDeadline, 'MM-dd')}
            </span>
          ) : (
            EMPTY_PILL
          )}
        </td>

        <td className="paColDays">
          {deadlineDays !== null ? (
            <span
              className={`paMetricPill ${
                deadlineDays < 0
                  ? 'paMetricPill--danger'
                  : deadlineDays <= 3
                    ? 'paMetricPill--warn'
                    : 'paMetricPill--success'
              }`}
            >
              {deadlineDays}d
            </span>
          ) : (
            EMPTY_PILL
          )}
        </td>

        <td onClick={stop}>
          <MultiAssigneeDropdown
            readOnly={!canWrite}
            kjx={kjx}
            disabled={!isEditMode}
            drawing={drawing}
            reviewers={reviewers}
            onUpdate={ids => updateDrawing(drawing.id, { assignees: ids })}
          />
        </td>

        <td className="paColStatus" onClick={stop}>
          <StatusBadge readOnly={!canWrite} disabled={!isEditMode} drawing={drawing} onStatusChange={s => updateDrawing(drawing.id, { status: s })} />
        </td>

        <td className="paColCmt" onClick={stop}>
          {!canWrite ? (
            <span className="paMetricPill">{drawing.manualCommentsCount}</span>
          ) : (
            <input
              type="number"
              min="0"
              className="paTableInput paTableInput--num"
              disabled={!isEditMode}
              readOnly={pcfManaged}
              title={pcfManagedTitle}
              value={drawing.manualCommentsCount}
              onChange={e => updateDrawing(drawing.id, { manualCommentsCount: parseInt(e.target.value, 10) || 0 })}
              aria-label={`Total comments for ${drawing.customId}`}
            />
          )}
        </td>

        <td className="paColOpen" onClick={stop}>
          {!canWrite ? (
            <span
              className={`paMetricPill ${
                drawing.manualOpenCommentsCount > 0 ? 'paMetricPill--danger' : 'paMetricPill--muted'
              }`}
            >
              {drawing.manualOpenCommentsCount}
            </span>
          ) : (
            <input
              type="number"
              min="0"
              className={`paTableInput paTableInput--num${
                drawing.manualOpenCommentsCount > 0 ? ' paTableInput--danger' : ''
              }`}
              disabled={!isEditMode}
              readOnly={pcfManaged}
              title={pcfManagedTitle}
              value={drawing.manualOpenCommentsCount}
              onChange={e => updateDrawing(drawing.id, { manualOpenCommentsCount: parseInt(e.target.value, 10) || 0 })}
              aria-label={`Open comments for ${drawing.customId}`}
            />
          )}
        </td>

        <td className="paColActions" onClick={stop}>
          {(!kjx || canDelete) && (
            <button
              type="button"
              disabled={!canDelete}
              onClick={() => canDelete && confirmAndDeleteDrawing(drawing, deleteDrawing)}
              title={isEditMode ? `Delete ${drawing.drawingNo || drawing.customId}` : undefined}
              aria-label="Delete drawing"
              className="nbIconButton nbIconButton--ghost paRowDangerBtn"
            >
              <Trash2 size={13} />
            </button>
          )}
        </td>
      </tr>
    );
  }
);

DrawingRow.displayName = 'DrawingRow';
