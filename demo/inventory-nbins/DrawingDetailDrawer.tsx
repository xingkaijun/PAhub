import React, { useEffect, useState } from 'react';
import { createPortal } from 'react-dom';
import {
  Check,
  CheckCircle2,
  ChevronLeft,
  ChevronRight,
  Circle,
  ExternalLink,
  History,
  Lock,
  Plus,
  StickyNote,
  X,
} from 'lucide-react';
import { differenceInCalendarDays, format } from 'date-fns';
import { useToast } from './components/Toast';
import type { DemoDrawing, DrawingStatus } from './mockData';

interface DrawingDetailDrawerProps {
  drawing: DemoDrawing | null;
  reviewers: readonly string[];
  disciplines: readonly string[];
  isEditMode: boolean;
  canGoPrev: boolean;
  canGoNext: boolean;
  onPrev: () => void;
  onNext: () => void;
  onClose: () => void;
  onUpdate: (drawingId: string, patch: Partial<DemoDrawing>, historyNote?: string) => void;
  onAddRemark: (drawingId: string, content: string) => void;
  onToggleRemark: (drawingId: string, remarkId: string) => void;
  onToggleTrackerDone: (drawingId: string, reviewer: string) => void;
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

function getHeroTone(drawing: DemoDrawing, deadlineDays: number | null): 'neutral' | 'warn' | 'info' | 'success' | 'danger' {
  if (drawing.status === 'Approved') return 'success';
  if (drawing.status === 'Waiting Reply') return 'info';
  if (drawing.status === 'Reviewing') {
    if (deadlineDays !== null && deadlineDays < 0) return 'danger';
    return 'warn';
  }
  return 'neutral';
}

function getWaitDays(drawing: DemoDrawing): number | null {
  if (drawing.status === 'Approved') return null;
  const changes = drawing.statusHistory.filter((h) => h.content.includes('Status:'));
  if (!changes.length) return null;
  return differenceInCalendarDays(new Date(), new Date(changes[changes.length - 1].createdAt));
}

export function DrawingDetailDrawer({
  drawing,
  reviewers,
  disciplines,
  isEditMode,
  canGoPrev,
  canGoNext,
  onPrev,
  onNext,
  onClose,
  onUpdate,
  onAddRemark,
  onToggleRemark,
  onToggleTrackerDone,
}: DrawingDetailDrawerProps) {
  const toast = useToast();
  const [remarkDraft, setRemarkDraft] = useState('');

  useEffect(() => {
    setRemarkDraft('');
  }, [drawing?.id]);

  useEffect(() => {
    if (!drawing) return;
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') {
        onClose();
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [drawing, onClose]);

  if (!drawing) return null;

  const deadlineDate = drawing.reviewDeadline ? new Date(drawing.reviewDeadline) : null;
  const deadlineDays = deadlineDate ? differenceInCalendarDays(deadlineDate, new Date()) : null;
  const isOverdue = drawing.status === 'Reviewing' && deadlineDays !== null && deadlineDays < 0;
  const heroTone = getHeroTone(drawing, deadlineDays);
  const waitDays = getWaitDays(drawing);
  const pcfManaged = Boolean(drawing.hasPcf);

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
    if (!trimmed) return;
    onAddRemark(drawing.id, trimmed);
    setRemarkDraft('');
    toast.success(`Added internal remark to #${drawing.customId}`);
  };

  const toggleReviewer = (name: string) => {
    if (!isEditMode) return;
    const exists = drawing.assignees.includes(name);
    const next = exists ? drawing.assignees.filter((a) => a !== name) : [...drawing.assignees, name];
    onUpdate(drawing.id, { assignees: next });
  };

  return createPortal(
    <div
      className="nbDrawerBackdrop"
      onClick={(e) => {
        if (e.target === e.currentTarget) onClose();
      }}
    >
      <aside className="nbDrawer" role="dialog" aria-modal="true" aria-label={`Drawing ${drawing.customId} details`}>
        <header className="nbDrawerHeader">
          <div className="nbDrawerTitleGroup">
            <div className="nbDetailHeader__eyebrow">
              <span>#{drawing.customId}</span>
              <span>·</span>
              <span>{drawing.drawingNo}</span>
              <span>·</span>
              <span>Ver {drawing.version || '0'}</span>
              <span>·</span>
              <span>Rd {drawing.currentRound}</span>
              {pcfManaged && <span className="nbTag nbTag--accent">PCF Managed</span>}
              {drawing.pcfOnline ? <span className="paPcfDot">● {drawing.pcfOnline} online</span> : null}
            </div>
            <h2 className="nbDetailHeader__title">{drawing.title}</h2>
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
            <button
              type="button"
              className="nbButton"
              onClick={() => toast.info(`Opening PCF viewer for ${drawing.drawingNo} (demo preview)`)}
            >
              <ExternalLink size={13} />
              Open PCF
            </button>
            <button type="button" className="nbIconButton nbIconButton--ghost" onClick={onClose} aria-label="Close drawer">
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
                <div>
                  <button
                    type="button"
                    disabled={!isEditMode}
                    className={`nbButton${drawing.checked ? ' nbButton--primary' : ''}`}
                    onClick={() =>
                      onUpdate(drawing.id, { checked: !drawing.checked, checkedSynced: false })
                    }
                  >
                    <Check size={13} />
                    {drawing.checked ? (drawing.checkedSynced ? 'Checked (Synced)' : 'Checked (Local)') : 'Mark Checked'}
                  </button>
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
                  <strong>{deadlineDate ? format(deadlineDate, 'yyyy-MM-dd') : '—'}</strong>
                </div>
              </div>
            </section>

            {/* Control Sheet */}
            <section className="nbSubmitCard">
              <div className="paSectionHeader">
                <h3 className="paSectionTitle">Review Stage & Metadata</h3>
                {!isEditMode && (
                  <span className="nbTag nbTag--muted">
                    <Lock size={10} /> Reviewer Read-Only
                  </span>
                )}
              </div>

              <div className="nbSegGrid" role="radiogroup" aria-label="Drawing status">
                {STATUS_OPTIONS.map((opt) => {
                  const active = drawing.status === opt.value;
                  return (
                    <button
                      key={opt.value}
                      type="button"
                      disabled={!isEditMode}
                      data-tone={opt.tone}
                      className={`nbSeg${active ? ' isActive' : ''}`}
                      style={!isEditMode ? { cursor: 'not-allowed', opacity: 0.7 } : undefined}
                      onClick={() => {
                        if (opt.value === drawing.status) return;
                        onUpdate(
                          drawing.id,
                          { status: opt.value },
                          `Status: ${drawing.status} -> ${opt.value} (Round ${drawing.currentRound})`
                        );
                        toast.success(`#${drawing.customId} moved to ${opt.value}`);
                      }}
                    >
                      <span className="nbSeg__code">{opt.code}</span>
                      <span className="nbSeg__label">{opt.label}</span>
                    </button>
                  );
                })}
              </div>

              <div className="paFormGrid">
                <div className="paField">
                  <label htmlFor="drawer-discipline">Discipline</label>
                  <select
                    id="drawer-discipline"
                    className="paInput"
                    disabled={!isEditMode}
                    value={drawing.discipline}
                    onChange={(e) => onUpdate(drawing.id, { discipline: e.target.value })}
                  >
                    {disciplines.map((d) => (
                      <option key={d} value={d}>
                        {d}
                      </option>
                    ))}
                  </select>
                </div>

                <div className="paField">
                  <label htmlFor="drawer-ver">
                    Version {pcfManaged ? '(PCF)' : ''}
                  </label>
                  <input
                    id="drawer-ver"
                    type="text"
                    className="paInput"
                    disabled={!isEditMode}
                    readOnly={pcfManaged}
                    title={pcfManaged ? 'Managed by the PCF' : undefined}
                    value={drawing.version}
                    onChange={(e) => onUpdate(drawing.id, { version: e.target.value })}
                  />
                </div>

                <div className="paField">
                  <label htmlFor="drawer-deadline">Deadline</label>
                  <input
                    id="drawer-deadline"
                    type="date"
                    className="paInput"
                    disabled={!isEditMode}
                    value={deadlineDate ? format(deadlineDate, 'yyyy-MM-dd') : ''}
                    onChange={(e) =>
                      onUpdate(drawing.id, {
                        reviewDeadline: e.target.value ? new Date(`${e.target.value}T18:00:00`).toISOString() : undefined,
                      })
                    }
                  />
                </div>

                <div className="paField">
                  <label htmlFor="drawer-open-cmt">
                    Open / Total {pcfManaged ? '(PCF)' : ''}
                  </label>
                  <div style={{ display: 'flex', gap: 4 }}>
                    <input
                      id="drawer-open-cmt"
                      type="number"
                      min={0}
                      className="paInput"
                      disabled={!isEditMode}
                      readOnly={pcfManaged}
                      title={pcfManaged ? 'Managed by the PCF' : 'Open comments'}
                      value={drawing.manualOpenCommentsCount}
                      onChange={(e) =>
                        onUpdate(drawing.id, {
                          manualOpenCommentsCount: Math.max(0, parseInt(e.target.value, 10) || 0),
                        })
                      }
                    />
                    <input
                      type="number"
                      min={0}
                      className="paInput"
                      disabled={!isEditMode}
                      readOnly={pcfManaged}
                      title={pcfManaged ? 'Managed by the PCF' : 'Total comments'}
                      value={drawing.manualCommentsCount}
                      onChange={(e) =>
                        onUpdate(drawing.id, {
                          manualCommentsCount: Math.max(0, parseInt(e.target.value, 10) || 0),
                        })
                      }
                    />
                  </div>
                </div>
              </div>

              <div style={{ marginTop: 14 }}>
                <span className="nbLabel">Assigned Reviewers & Tracker Sign-Off</span>
                <div className="paAssigneeWrap">
                  {reviewers.map((person) => {
                    const selected = drawing.assignees.includes(person);
                    const done = Boolean(drawing.trackerDoneBy?.[person]);
                    return (
                      <div
                        key={person}
                        className={`paAssigneeChip${selected ? ' isSelected' : ''}`}
                        style={!isEditMode ? { opacity: 0.72 } : undefined}
                      >
                        <button
                          type="button"
                          disabled={!isEditMode}
                          onClick={() => toggleReviewer(person)}
                          style={{
                            border: 0,
                            background: 'transparent',
                            padding: 0,
                            color: 'inherit',
                            fontWeight: 'inherit',
                            cursor: isEditMode ? 'pointer' : 'not-allowed',
                          }}
                        >
                          {person}
                        </button>
                        {selected && (
                          <button
                            type="button"
                            disabled={!isEditMode}
                            title="Toggle review tracker sign-off"
                            className={`paTrackerBadge${done ? ' isDone' : ''}`}
                            style={{ border: 0, cursor: isEditMode ? 'pointer' : 'not-allowed' }}
                            onClick={() => onToggleTrackerDone(drawing.id, person)}
                          >
                            {done ? 'Done ✓' : 'Pending'}
                          </button>
                        )}
                      </div>
                    );
                  })}
                </div>
              </div>
            </section>

            {/* Internal Remarks */}
            <section className="paSectionCard">
              <div className="paSectionHeader">
                <h3 className="paSectionTitle">
                  <StickyNote size={12} style={{ verticalAlign: 'middle', marginRight: 6 }} />
                  Internal Notes ({drawing.remarks.length})
                </h3>
                <span className="nbTag nbTag--muted">
                  {drawing.remarks.filter((r) => !r.resolved).length} open
                </span>
              </div>

              <div className="paRemarkList">
                {drawing.remarks.map((remark) => {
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
                        disabled={!isEditMode}
                        onClick={() => onToggleRemark(drawing.id, remark.id)}
                        title={remark.resolved ? 'Reopen remark' : 'Mark resolved'}
                        style={{
                          border: 0,
                          background: 'transparent',
                          padding: 0,
                          marginTop: 2,
                          color: remark.resolved ? 'var(--nb-st-success)' : 'var(--nb-accent)',
                          cursor: isEditMode ? 'pointer' : 'not-allowed',
                        }}
                      >
                        {remark.resolved ? <CheckCircle2 size={15} /> : <Circle size={15} />}
                      </button>
                      <span className="paRemarkContent">{remark.content}</span>
                      <span className="paRemarkDate">{format(new Date(remark.createdAt), 'MM-dd')}</span>
                    </div>
                  );
                })}
                {drawing.remarks.length === 0 && (
                  <p style={{ margin: '4px 0 8px', color: 'var(--nb-muted-1)', fontSize: 11.5 }}>
                    No internal remarks logged yet. Add one below or via the command terminal.
                  </p>
                )}
              </div>

              <form onSubmit={submitRemark} style={{ marginTop: 12 }}>
                <textarea
                  className="nbTextarea"
                  rows={2}
                  disabled={!isEditMode}
                  value={remarkDraft}
                  onChange={(e) => setRemarkDraft(e.target.value)}
                  placeholder={
                    isEditMode
                      ? 'Add internal note (e.g. #urgent Verify frame 45 scantling)...'
                      : 'Sign in as Administrator to add remarks'
                  }
                />
                <div className="paQuickTagBar">
                  <div className="nbInline">
                    {['#urgent', '#hold', '#class'].map((tag) => (
                      <button
                        key={tag}
                        type="button"
                        className="paTerminalChip"
                        disabled={!isEditMode}
                        onClick={() =>
                          setRemarkDraft((prev) => (prev.trim() ? `${prev.trim()} ${tag} ` : `${tag} `))
                        }
                      >
                        {tag}
                      </button>
                    ))}
                  </div>
                  <button
                    type="submit"
                    className="nbButton nbButton--primary"
                    disabled={!isEditMode || !remarkDraft.trim()}
                  >
                    <Plus size={13} />
                    Add Remark
                  </button>
                </div>
              </form>
            </section>

            {/* Status Timeline */}
            <section className="paSectionCard">
              <div className="paSectionHeader">
                <h3 className="paSectionTitle">
                  <History size={12} style={{ verticalAlign: 'middle', marginRight: 6 }} />
                  Status & Audit Stream ({drawing.statusHistory.length})
                </h3>
              </div>
              <ul className="nbTimeline">
                {drawing.statusHistory
                  .slice()
                  .reverse()
                  .map((item, idx) => (
                    <li key={item.id} className={`nbTlItem${idx === 0 ? ' isCurrent' : ''}`}>
                      <span className="nbTlItem__dot" aria-hidden="true" />
                      <div style={{ display: 'flex', justifyContent: 'space-between', gap: 12 }}>
                        <span style={{ fontWeight: 600, color: 'var(--nb-ink-1)' }}>{item.content}</span>
                        <span className="paRemarkDate">{format(new Date(item.createdAt), 'MM-dd HH:mm')}</span>
                      </div>
                    </li>
                  ))}
              </ul>
            </section>
          </div>
        </div>
      </aside>
    </div>,
    document.body
  );
}
