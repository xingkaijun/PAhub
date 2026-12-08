import React, { useEffect, useMemo, useState } from 'react';
import {
  CheckCircle2,
  ChevronLeft,
  ChevronRight,
  Circle,
  ExternalLink,
  History,
  Lock,
  Plus,
  StickyNote,
  Unlock,
  X,
} from 'lucide-react';
import { differenceInCalendarDays } from 'date-fns';
import { apiClient } from '../services/api/apiClient';
import { pcfApi } from '../services/api/pcfApi';
import { useStore } from '../store';
import { Drawing, DrawingStatus, ReviewTrackerEntry } from '../types';
import { assigneeChecked, displayedAssignees, personId, personName, toggleAssignee } from '../lib/assignee-display';
import { safeFormatDate, toValidDate } from '../lib/date';
import { findDuplicateCustomId, resolveCustomIdCommit } from '../lib/drawing-id';
import { useToast } from './nbins/Toast';
import { WorkspaceDrawer } from './nbins/WorkspaceDrawer';

export interface DrawingDetailDrawerProps {
  drawing: Drawing | null;
  drawings?: Drawing[];
  activeProjectId: string;
  reviewers: (string | { id: string; name: string })[];
  disciplines: string[];
  trackerEntry: Record<string, ReviewTrackerEntry>;
  pcfOnline: number;
  isEditMode: boolean;
  canWrite: boolean;
  canGoPrev: boolean;
  canGoNext: boolean;
  onPrev: () => void;
  onNext: () => void;
  onClose: () => void;
  onUpdate: (drawingId: string, patch: Partial<Drawing>) => void;
  onAddRemark: (drawingId: string, content: string) => void;
  onToggleRemark: (drawingId: string, remarkId: string) => void;
  onToggleTrackerDone: (drawingId: string, assigneeKey: string) => void;
}

const STATUS_OPTIONS: Array<{
  value: DrawingStatus;
  code: string;
  label: string;
  tone: 'neutral' | 'warn' | 'info' | 'success';
}> = [
  { value: 'Pending', code: 'PND', label: 'Pending', tone: 'neutral' },
  { value: 'Reviewing', code: 'REV', label: 'Reviewing', tone: 'warn' },
  { value: 'Waiting Reply', code: 'WTR', label: 'Waiting', tone: 'info' },
  { value: 'Approved', code: 'APP', label: 'Approved', tone: 'success' },
];

function getHeroTone(
  drawing: Drawing,
  deadlineDays: number | null
): 'neutral' | 'warn' | 'info' | 'success' | 'danger' {
  if (drawing.status === 'Approved') return 'success';
  if (drawing.status === 'Waiting Reply') return 'info';
  if (drawing.status === 'Reviewing') {
    if (deadlineDays !== null && deadlineDays < 0) return 'danger';
    return 'warn';
  }
  return 'neutral';
}

function getWaitDays(drawing: Drawing): number | null {
  if (drawing.status === 'Approved') return null;
  const changes = (drawing.statusHistory || []).filter(h => h.content.includes('Status:'));
  if (!changes.length) return null;
  const lastDate = toValidDate(changes[changes.length - 1].createdAt);
  if (!lastDate) return null;
  return differenceInCalendarDays(new Date(), lastDate);
}

export const DrawingDetailDrawer: React.FC<DrawingDetailDrawerProps> = ({
  drawing,
  drawings = [],
  activeProjectId,
  reviewers,
  disciplines,
  trackerEntry,
  pcfOnline,
  isEditMode,
  canWrite,
  canGoPrev,
  canGoNext,
  onPrev,
  onNext,
  onClose,
  onUpdate,
  onAddRemark,
  onToggleRemark,
  onToggleTrackerDone,
}) => {
  const toast = useToast();
  const session = useStore(s => s.session);
  const kjx = session?.mode === 'kjx';
  const [remarkDraft, setRemarkDraft] = useState('');
  const [basicInfoUnlocked, setBasicInfoUnlocked] = useState(false);
  const [customIdDraft, setCustomIdDraft] = useState(drawing?.customId ?? '');

  useEffect(() => {
    setRemarkDraft('');
    setBasicInfoUnlocked(false);
    setCustomIdDraft(drawing?.customId ?? '');
  }, [drawing?.id]);

  useEffect(() => {
    setCustomIdDraft(drawing?.customId ?? '');
  }, [drawing?.customId]);

  const disciplineOptions = useMemo(() => {
    if (!drawing) return disciplines;
    return disciplines.includes(drawing.discipline)
      ? disciplines
      : [drawing.discipline, ...disciplines].filter(Boolean);
  }, [drawing, disciplines]);

  const allPeople = useMemo(() => {
    if (!drawing) return reviewers.map(r => ({ id: personId(r), name: personName(r), raw: r }));
    const list = reviewers.map(r => ({ id: personId(r), name: personName(r), raw: r }));
    if (kjx) {
      for (const assigned of displayedAssignees(drawing.assignees || [], reviewers)) {
        if (!list.some(p => p.id === assigned.id)) {
          list.push({ id: assigned.id, name: assigned.name, raw: assigned });
        }
      }
    } else {
      for (const a of drawing.assignees || []) {
        if (!list.some(p => p.name === a || p.id === a)) {
          list.push({ id: a, name: a, raw: a });
        }
      }
    }
    return list;
  }, [drawing, reviewers, kjx]);

  if (!drawing) return null;

  const editable = isEditMode && canWrite;
  const basicInfoEditable = editable && basicInfoUnlocked;
  const customIdConflict = findDuplicateCustomId(drawings, drawing.id, customIdDraft);
  // 只在编辑结束（失焦 / 回车）时写入一次最终值；重复则退回原值，半截输入不会进入保存队列
  const commitCustomId = () => {
    const result = resolveCustomIdCommit(drawings, drawing.id, customIdDraft, drawing.customId);
    if (result.action === 'commit') {
      setCustomIdDraft(result.value);
      onUpdate(drawing.id, { customId: result.value });
    } else if (result.action === 'reject') {
      const owner = result.conflict.drawingNo || result.conflict.title || result.conflict.id;
      toast.error(`ID "${customIdDraft.trim()}" is already used by ${owner}. Kept the original ID.`);
      setCustomIdDraft(drawing.customId ?? '');
    } else {
      setCustomIdDraft(drawing.customId ?? '');
    }
  };
  const deadlineDate = toValidDate(drawing.reviewDeadline);
  const deadlineDays = deadlineDate ? differenceInCalendarDays(deadlineDate, new Date()) : null;
  const isOverdue = drawing.status === 'Reviewing' && deadlineDays !== null && deadlineDays < 0;
  const heroTone = getHeroTone(drawing, deadlineDays);
  const waitDays = getWaitDays(drawing);
  const pcfManaged = drawing.hasPcf === true;
  const pcfManagedTitle = pcfManaged ? 'Managed by the PCF' : undefined;

  const heroCode =
    drawing.status === 'Approved'
      ? 'APP'
      : drawing.status === 'Waiting Reply'
        ? 'WTR'
        : drawing.status === 'Reviewing'
          ? isOverdue
            ? 'OVD'
            : 'REV'
          : 'PND';

  const heroSubtitle =
    drawing.status === 'Approved'
      ? 'Closed and accepted in current round.'
      : isOverdue
        ? `Review deadline exceeded by ${Math.abs(deadlineDays!)} day(s).`
        : deadlineDays !== null
          ? `${deadlineDays} day(s) remaining until review deadline.`
          : 'No active review deadline set.';

  const submitRemark = (e: React.FormEvent) => {
    e.preventDefault();
    const trimmed = remarkDraft.trim();
    if (!trimmed || !editable) return;
    onAddRemark(drawing.id, trimmed);
    setRemarkDraft('');
    toast.success(`Added internal note to #${drawing.customId}`);
  };

  const handleToggleReviewer = (raw: string | { id: string; name: string }) => {
    if (!editable) return;
    if (kjx) {
      onUpdate(drawing.id, { assignees: toggleAssignee(drawing.assignees || [], raw, reviewers) });
      return;
    }
    const name = personName(raw);
    const current = drawing.assignees || [];
    const next = current.includes(name) ? current.filter(a => a !== name) : [...current, name];
    onUpdate(drawing.id, { assignees: next });
  };

  const canToggleSignOff = (assigneeKey: string) => {
    if (kjx) {
      const role = session?.user?.role;
      const elevated = role === 'admin' || role === 'manager';
      return elevated || (role === 'reviewer' && session?.user?.id === assigneeKey);
    }
    return isEditMode;
  };

  const openPcfViewer = async () => {
    const href = `/pcf/${encodeURIComponent(activeProjectId)}/${encodeURIComponent(drawing.id)}`;
    if (import.meta.env.MODE !== 'hub') {
      toast.info(`PCF viewer is available in Hub mode (${drawing.drawingNo}).`);
      return;
    }
    if (!apiClient.hasToken()) {
      window.open(href, '_blank', 'noopener,noreferrer');
      return;
    }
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
      toast.error(error, 'Unable to open PCF viewer');
    }
  };

  const remarks = drawing.remarks || [];
  const history = drawing.statusHistory || [];

  return (
      <WorkspaceDrawer label={`Drawing ${drawing.customId} details`} onClose={onClose}>
        <header className="nbDrawerHeader">
          <div className="nbDrawerTitleGroup">
            <div className="nbDetailHeader__eyebrow">
              <span>#{drawing.customId || '\u2014'}</span>
              <span>·</span>
              <span>{drawing.drawingNo || '\u2014'}</span>
              <span>·</span>
              <span>Ver {drawing.version || '0'}</span>
              <span>·</span>
              <span>Rd {drawing.currentRound}</span>
              {pcfManaged && <span className="nbTag nbTag--accent">PCF Managed</span>}
              {pcfOnline > 0 && <span className="paPcfDot">● {pcfOnline} online</span>}
            </div>
            <h2 className="nbDetailHeader__title">{drawing.title || drawing.drawingNo || 'Untitled Drawing'}</h2>
          </div>

          <div className="nbDrawerHeaderActions">
            <button
              type="button"
              className="nbIconButton"
              onClick={onPrev}
              disabled={!canGoPrev}
              title="Previous drawing"
              aria-label="Previous drawing"
            >
              <ChevronLeft size={15} />
            </button>
            <button
              type="button"
              className="nbIconButton"
              onClick={onNext}
              disabled={!canGoNext}
              title="Next drawing"
              aria-label="Next drawing"
            >
              <ChevronRight size={15} />
            </button>
            <button type="button" className="nbButton" onClick={openPcfViewer}>
              <ExternalLink size={13} />
              Open PCF
            </button>
            <button
              type="button"
              className="nbIconButton nbIconButton--ghost"
              data-drawer-close
              onClick={onClose}
              aria-label="Close drawer"
            >
              <X size={16} />
            </button>
          </div>
        </header>

        <div className="nbDrawerBody">
          <div className="nbDetailStack">
            {/* Hero Status Card */}
            <section className={`nbDetailHero nbDetailHero--${heroTone}`}>
              <div className="nbDetailHero__grid">
                <div>
                  <span className="nbLabel">Stage Code</span>
                  <div className="nbDetailHero__code">{heroCode}</div>
                </div>
                <div style={{ flex: 1, minWidth: 0 }}>
                  <div className="nbDetailHero__label">{drawing.status}</div>
                  <p className="nbDetailHero__sub">{heroSubtitle}</p>
                </div>
              </div>

              <div className="paDrawerMetaGrid">
                <div className="paDrawerMetaCell">
                  <span className="nbLabel">Discipline</span>
                  <strong>{drawing.discipline}</strong>
                </div>
                <div className="paDrawerMetaCell">
                  <span className="nbLabel">Wait Days</span>
                  <strong>{waitDays !== null ? `${waitDays}d` : '—'}</strong>
                </div>
                <div className="paDrawerMetaCell">
                  <span className="nbLabel">Comments (Open / Total)</span>
                  <strong>
                    {drawing.manualOpenCommentsCount} / {drawing.manualCommentsCount}
                  </strong>
                </div>
                <div className="paDrawerMetaCell">
                  <span className="nbLabel">Deadline</span>
                  <strong>{deadlineDate ? safeFormatDate(deadlineDate, 'yyyy-MM-dd') : '—'}</strong>
                </div>
              </div>
            </section>

            {/* Control Sheet */}
            <section className="nbSubmitCard">
              <div className="paSectionHeader">
                <h3 className="paSectionTitle">Review Stage & Metadata</h3>
                {!editable && (
                  <span className="nbTag nbTag--muted">
                    <Lock size={10} /> Reviewer Read-Only
                  </span>
                )}
              </div>

              <div className="nbSegGrid" role="radiogroup" aria-label="Drawing status">
                {STATUS_OPTIONS.map(opt => {
                  const active = drawing.status === opt.value;
                  return (
                    <button
                      key={opt.value}
                      type="button"
                      disabled={!editable}
                      data-tone={opt.tone}
                      className={`nbSeg${active ? ' isActive' : ''}`}
                      style={!editable ? { cursor: 'not-allowed', opacity: 0.7 } : undefined}
                      onClick={() => {
                        if (opt.value === drawing.status) return;
                        onUpdate(drawing.id, { status: opt.value });
                        toast.success(`#${drawing.customId} moved to ${opt.value}`);
                      }}
                    >
                      <span className="nbSeg__code">{opt.code}</span>
                      <span className="nbSeg__label">{opt.label}</span>
                    </button>
                  );
                })}
              </div>

              <div className="paBasicInfoHeader">
                <span className="nbLabel" style={{ marginBottom: 0 }}>Basic Info</span>
                {editable && (
                  <button
                    type="button"
                    className={`paLockToggle${basicInfoUnlocked ? ' isUnlocked' : ''}`}
                    data-testid="drawer-basic-info-lock"
                    aria-pressed={basicInfoUnlocked}
                    aria-label={basicInfoUnlocked ? 'Lock basic info' : 'Unlock basic info'}
                    title={basicInfoUnlocked ? 'Lock basic info to prevent accidental edits' : 'Unlock to edit basic info'}
                    onClick={() => {
                      const next = !basicInfoUnlocked;
                      if (!next) setCustomIdDraft(drawing.customId ?? '');
                      setBasicInfoUnlocked(next);
                    }}
                  >
                    {basicInfoUnlocked ? <Unlock size={11} /> : <Lock size={11} />}
                    <span>{basicInfoUnlocked ? 'Unlocked' : 'Locked'}</span>
                  </button>
                )}
              </div>

              <div className="paFormGrid">
                <div className="paField">
                  <label htmlFor="drawer-custom-id">ID</label>
                  <input
                    id="drawer-custom-id"
                    type="text"
                    className={`paInput nbMono${customIdConflict ? ' paInput--error' : ''}`}
                    disabled={!basicInfoEditable}
                    aria-invalid={Boolean(customIdConflict)}
                    value={customIdDraft}
                    onChange={e => setCustomIdDraft(e.target.value)}
                    onBlur={commitCustomId}
                    onKeyDown={e => {
                      if (e.key === 'Enter') {
                        e.preventDefault();
                        e.currentTarget.blur();
                      } else if (e.key === 'Escape') {
                        e.preventDefault();
                        e.stopPropagation();
                        setCustomIdDraft(drawing.customId ?? '');
                      }
                    }}
                    placeholder="e.g. 001"
                  />
                </div>

                <div className="paField paField--span3">
                  <label htmlFor="drawer-drawing-no">Drawing No.</label>
                  <input
                    id="drawer-drawing-no"
                    type="text"
                    className="paInput nbMono"
                    disabled={!basicInfoEditable}
                    title={pcfManaged ? 'Changes also sync to the linked PCF' : undefined}
                    value={drawing.drawingNo ?? ''}
                    onChange={e => onUpdate(drawing.id, { drawingNo: e.target.value })}
                    placeholder="e.g. H2684-100-01"
                  />
                </div>

                {customIdConflict && (
                  <p role="alert" data-testid="drawer-custom-id-error" className="paFieldError paField--full">
                    ID &ldquo;{customIdDraft.trim()}&rdquo; is already used by{' '}
                    {customIdConflict.drawingNo || customIdConflict.title || customIdConflict.id}. Each drawing must have a unique ID.
                  </p>
                )}

                <div className="paField paField--full">
                  <label htmlFor="drawer-title">Drawing Title</label>
                  <input
                    id="drawer-title"
                    type="text"
                    className="paInput"
                    disabled={!basicInfoEditable}
                    title={pcfManaged ? 'Changes also sync to the linked PCF' : undefined}
                    value={drawing.title ?? ''}
                    onChange={e => onUpdate(drawing.id, { title: e.target.value })}
                    placeholder="Drawing title"
                  />
                </div>

                <div className="paField paField--span2">
                  <label htmlFor="drawer-discipline">Discipline</label>
                  <select
                    id="drawer-discipline"
                    className="paInput"
                    disabled={!basicInfoEditable}
                    value={drawing.discipline}
                    onChange={e => onUpdate(drawing.id, { discipline: e.target.value })}
                  >
                    {disciplineOptions.map(d => (
                      <option key={d} value={d}>
                        {d}
                      </option>
                    ))}
                  </select>
                </div>

                <div className="paField paField--span2">
                  <label htmlFor="drawer-ver">Version {pcfManaged ? '(PCF)' : ''}</label>
                  <input
                    id="drawer-ver"
                    type="text"
                    className="paInput"
                    disabled={!basicInfoEditable}
                    readOnly={pcfManaged}
                    title={pcfManagedTitle}
                    value={drawing.version}
                    onChange={e => onUpdate(drawing.id, { version: e.target.value })}
                  />
                </div>
              </div>

              <div className="paFormGrid">
                <div className="paField paField--span2">
                  <label htmlFor="drawer-deadline">Deadline</label>
                  <input
                    id="drawer-deadline"
                    type="date"
                    className="paInput"
                    disabled={!editable}
                    value={deadlineDate ? safeFormatDate(deadlineDate, 'yyyy-MM-dd', '') : ''}
                    onChange={e =>
                      onUpdate(drawing.id, {
                        reviewDeadline: e.target.value
                          ? new Date(`${e.target.value}T18:00:00`).toISOString()
                          : undefined,
                      })
                    }
                  />
                </div>

                <div className="paField paField--span2">
                  <label htmlFor="drawer-total-cmt">Total / Open {pcfManaged ? '(PCF)' : ''}</label>
                  <div style={{ display: 'flex', gap: 4 }}>
                    <input
                      id="drawer-total-cmt"
                      type="number"
                      min={0}
                      className="paInput"
                      disabled={!editable}
                      readOnly={pcfManaged}
                      title={pcfManaged ? pcfManagedTitle : 'Total comments'}
                      value={drawing.manualCommentsCount}
                      onChange={e =>
                        onUpdate(drawing.id, {
                          manualCommentsCount: Math.max(0, parseInt(e.target.value, 10) || 0),
                        })
                      }
                    />
                    <input
                      id="drawer-open-cmt"
                      type="number"
                      min={0}
                      className="paInput"
                      disabled={!editable}
                      readOnly={pcfManaged}
                      title={pcfManaged ? pcfManagedTitle : 'Open comments'}
                      value={drawing.manualOpenCommentsCount}
                      onChange={e =>
                        onUpdate(drawing.id, {
                          manualOpenCommentsCount: Math.max(0, parseInt(e.target.value, 10) || 0),
                        })
                      }
                    />
                  </div>
                </div>
              </div>

              <div style={{ marginTop: 14 }}>
                <span className="nbLabel">Assigned Reviewers & Tracker Sign-Off</span>
                <div className="paAssigneeWrap">
                  {allPeople.map(person => {
                    const selected = kjx
                      ? assigneeChecked(drawing.assignees || [], person.raw, reviewers)
                      : (drawing.assignees || []).includes(person.name);
                    const trackerKey = kjx ? person.id : person.name;
                    const done = Boolean(trackerEntry?.[trackerKey]?.done);
                    const signOffAllowed = canToggleSignOff(trackerKey);

                    return (
                      <div
                        key={person.id}
                        className={`paAssigneeChip${selected ? ' isSelected' : ''}`}
                        style={!editable && !selected ? { opacity: 0.72 } : undefined}
                      >
                        <button
                          type="button"
                          disabled={!editable}
                          onClick={() => handleToggleReviewer(person.raw)}
                          style={{
                            border: 0,
                            background: 'transparent',
                            padding: 0,
                            color: 'inherit',
                            fontWeight: 'inherit',
                            cursor: editable ? 'pointer' : 'not-allowed',
                          }}
                        >
                          {person.name}
                        </button>
                        {selected && (
                          <button
                            type="button"
                            disabled={!signOffAllowed}
                            title={
                              signOffAllowed
                                ? 'Toggle review tracker sign-off'
                                : 'Only the assigned reviewer or an administrator can sign off'
                            }
                            className={`paTrackerBadge${done ? ' isDone' : ''}`}
                            style={{ border: 0, cursor: signOffAllowed ? 'pointer' : 'not-allowed' }}
                            onClick={() => signOffAllowed && onToggleTrackerDone(drawing.id, trackerKey)}
                          >
                            {done ? 'Done ✓' : 'Pending'}
                          </button>
                        )}
                      </div>
                    );
                  })}
                  {allPeople.length === 0 && (
                    <span style={{ fontSize: 11.5, color: 'var(--nb-muted-1)' }}>
                      No reviewers configured. Open Team Setup to add reviewers.
                    </span>
                  )}
                </div>
              </div>
            </section>

            {/* Internal Notes */}
            <section className="paSectionCard">
              <div className="paSectionHeader">
                <h3 className="paSectionTitle">
                  <StickyNote size={12} style={{ verticalAlign: 'middle', marginRight: 6 }} />
                  Internal Notes ({remarks.length})
                </h3>
                <span className="nbTag nbTag--muted">
                  {remarks.filter(r => !r.resolved).length} open
                </span>
              </div>

              <div className="paRemarkList">
                {remarks.map(remark => {
                  const lower = remark.content.toLowerCase();
                  const toneClass = lower.includes('#urgent')
                    ? ' paRemarkRow--urgent'
                    : lower.includes('#hold')
                      ? ' paRemarkRow--hold'
                      : lower.startsWith('#')
                        ? ' paRemarkRow--tag'
                        : '';
                  return (
                    <div
                      key={remark.id}
                      className={`paRemarkRow${toneClass}${remark.resolved ? ' isResolved' : ''}`}
                    >
                      <button
                        type="button"
                        disabled={!editable}
                        onClick={() => onToggleRemark(drawing.id, remark.id)}
                        title={remark.resolved ? 'Reopen note' : 'Mark resolved'}
                        style={{
                          border: 0,
                          background: 'transparent',
                          padding: 0,
                          marginTop: 2,
                          color: remark.resolved ? 'var(--nb-st-success)' : 'var(--nb-accent)',
                          cursor: editable ? 'pointer' : 'not-allowed',
                        }}
                      >
                        {remark.resolved ? <CheckCircle2 size={15} /> : <Circle size={15} />}
                      </button>
                      <span className="paRemarkContent">{remark.content}</span>
                      <span className="paRemarkDate">
                        {safeFormatDate(remark.createdAt, 'MM-dd')}
                      </span>
                    </div>
                  );
                })}
                {remarks.length === 0 && (
                  <p style={{ margin: '4px 0 8px', color: 'var(--nb-muted-1)', fontSize: 11.5 }}>
                    No internal notes logged yet. Add one below or via the command terminal.
                  </p>
                )}
              </div>

              <form onSubmit={submitRemark} style={{ marginTop: 12 }}>
                <textarea
                  className="nbTextarea"
                  rows={2}
                  disabled={!editable}
                  value={remarkDraft}
                  onChange={e => setRemarkDraft(e.target.value)}
                  placeholder={
                    editable
                      ? 'Add internal note (e.g. #urgent Verify frame 45 scantling)...'
                      : 'Sign in as Administrator to add internal notes'
                  }
                />
                <div className="paQuickTagBar">
                  <div className="nbInline">
                    {['#urgent', '#hold', '#class'].map(tag => (
                      <button
                        key={tag}
                        type="button"
                        className="paTerminalChip"
                        disabled={!editable}
                        onClick={() =>
                          setRemarkDraft(prev => (prev.trim() ? `${prev.trim()} ${tag} ` : `${tag} `))
                        }
                      >
                        {tag}
                      </button>
                    ))}
                  </div>
                  <button
                    type="submit"
                    className="nbButton nbButton--primary"
                    disabled={!editable || !remarkDraft.trim()}
                  >
                    <Plus size={13} />
                    Add Note
                  </button>
                </div>
              </form>
            </section>

            {/* Status Timeline */}
            <section className="paSectionCard">
              <div className="paSectionHeader">
                <h3 className="paSectionTitle">
                  <History size={12} style={{ verticalAlign: 'middle', marginRight: 6 }} />
                  Status & Audit Stream ({history.length})
                </h3>
              </div>
              {history.length === 0 ? (
                <p style={{ margin: 0, color: 'var(--nb-muted-1)', fontSize: 11.5 }}>
                  No status transitions recorded yet.
                </p>
              ) : (
                <ul className="nbTimeline">
                  {history
                    .slice()
                    .reverse()
                    .map((item, idx) => (
                      <li key={item.id} className={`nbTlItem${idx === 0 ? ' isCurrent' : ''}`}>
                        <span className="nbTlItem__dot" aria-hidden="true" />
                        <div style={{ display: 'flex', justifyContent: 'space-between', gap: 12 }}>
                          <span style={{ fontWeight: 600, color: 'var(--nb-ink-1)' }}>
                            {item.content}
                          </span>
                          <span className="paRemarkDate">
                            {safeFormatDate(item.createdAt, 'MM-dd HH:mm')}
                          </span>
                        </div>
                      </li>
                    ))}
                </ul>
              )}
            </section>
          </div>
        </div>
      </WorkspaceDrawer>
  );
};
