import React, { useMemo, useState } from 'react';
import { Check, DownloadCloud, FileUp, Layers, Trash2 } from 'lucide-react';
import { WorkspaceDialog } from './components/WorkspaceDialog';
import { useToast } from './components/Toast';
import type { BuilderReplyCandidate, DemoDrawing } from './mockData';

interface BulkLoadDialogProps {
  open: boolean;
  onClose: () => void;
  onImport: (rows: Array<{ customId: string; drawingNo: string; discipline: string; title: string }>) => void;
}

const SAMPLE_BULK_TEXT = `029\tPG-H2684-H-102\tHull & Structure\tRudder Horn & Stern Frame Casting Detail
030\tPG-H2684-P-114\tPiping\tCargo Tank Dome & Spray Pump Piping Isometric
031\tPG-H2684-E-088\tElectrical\tShore Connection Box & Interlock Arrangement`;

function parseLines(raw: string) {
  const rows: Array<{ customId: string; drawingNo: string; discipline: string; title: string }> = [];
  const skipped: string[] = [];
  raw
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter(Boolean)
    .forEach((line) => {
      const parts = line.includes('\t') ? line.split('\t') : line.split(',');
      if (parts.length < 4) {
        skipped.push(line);
        return;
      }
      const customId = parts[0].trim();
      const drawingNo = parts[1].trim();
      const discipline = parts[2].trim();
      const title = parts.slice(3).join(',').trim();
      if (!customId || !drawingNo || !discipline || !title) {
        skipped.push(line);
        return;
      }
      rows.push({ customId, drawingNo, discipline, title });
    });
  return { rows, skipped };
}

export function BulkLoadDialog({ open, onClose, onImport }: BulkLoadDialogProps) {
  const toast = useToast();
  const [text, setText] = useState(SAMPLE_BULK_TEXT);
  const parsed = useMemo(() => parseLines(text), [text]);

  if (!open) return null;

  return (
    <WorkspaceDialog
      eyebrow="Inventory Intake"
      title="Bulk Load Drawings"
      wide
      onClose={onClose}
      actions={
        <>
          <button type="button" className="nbButton" onClick={() => setText(SAMPLE_BULK_TEXT)}>
            Reset Sample
          </button>
          <button
            type="button"
            className="nbButton nbButton--primary"
            disabled={parsed.rows.length === 0}
            onClick={() => {
              onImport(parsed.rows);
              if (parsed.skipped.length > 0) {
                toast.info(`Imported ${parsed.rows.length} rows (${parsed.skipped.length} invalid lines skipped).`);
              } else {
                toast.success(`Loaded ${parsed.rows.length} drawing(s) into Inventory.`);
              }
              onClose();
            }}
          >
            <FileUp size={13} />
            Load {parsed.rows.length} Drawing(s)
          </button>
        </>
      }
    >
      <p style={{ color: 'var(--nb-muted-1)', lineHeight: 1.5 }}>
        Paste tab- or comma-separated lines with 4 columns: <code className="nbMono">ID, Drawing No., Discipline, Title</code>.
      </p>
      <textarea
        className="nbTextarea"
        rows={7}
        style={{ fontFamily: 'var(--nb-mono)', fontSize: 11.5 }}
        value={text}
        onChange={(e) => setText(e.target.value)}
        placeholder="029&#9;PG-H2684-H-102&#9;Hull & Structure&#9;Rudder Horn Detail"
      />
      <div className="nbInline" style={{ justifyContent: 'space-between' }}>
        <span className="nbTag nbTag--accent">Parsed: {parsed.rows.length} valid</span>
        {parsed.skipped.length > 0 && (
          <span className="statusBadge statusBadge--warn">Skipped: {parsed.skipped.length}</span>
        )}
      </div>
    </WorkspaceDialog>
  );
}

interface TeamSetupDialogProps {
  open: boolean;
  disciplines: readonly string[];
  reviewers: readonly string[];
  teamMap: Record<string, string[]>;
  onSave: (nextMap: Record<string, string[]>) => void;
  onClose: () => void;
}

export function TeamSetupDialog({
  open,
  disciplines,
  reviewers,
  teamMap,
  onSave,
  onClose,
}: TeamSetupDialogProps) {
  const toast = useToast();
  const [draft, setDraft] = useState<Record<string, string[]>>(() => ({ ...teamMap }));

  if (!open) return null;

  const toggleMember = (discipline: string, reviewer: string) => {
    setDraft((prev) => {
      const current = prev[discipline] || [];
      const next = current.includes(reviewer)
        ? current.filter((item) => item !== reviewer)
        : [...current, reviewer];
      return { ...prev, [discipline]: next };
    });
  };

  return (
    <WorkspaceDialog
      eyebrow="Discipline Roster"
      title="Team Setup & Default Assignees"
      wide
      onClose={onClose}
      actions={
        <button
          type="button"
          className="nbButton nbButton--primary"
          onClick={() => {
            onSave(draft);
            toast.success('Updated default discipline reviewers.');
            onClose();
          }}
        >
          <Layers size={13} />
          Save Roster
        </button>
      }
    >
      <p style={{ color: 'var(--nb-muted-1)' }}>
        Assign default technical reviewers per discipline for quick assignment and review tracking.
      </p>
      <div className="paDialogList">
        {disciplines.map((disc) => {
          const selected = draft[disc] || [];
          return (
            <div key={disc} className="paTeamRow">
              <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center' }}>
                <strong style={{ fontSize: 12 }}>{disc}</strong>
                <span className="nbTag nbTag--muted">{selected.length} assigned</span>
              </div>
              <div className="paAssigneeWrap" style={{ marginTop: 2 }}>
                {reviewers.map((person) => {
                  const isOn = selected.includes(person);
                  return (
                    <button
                      key={person}
                      type="button"
                      className={`paAssigneeChip${isOn ? ' isSelected' : ''}`}
                      onClick={() => toggleMember(disc, person)}
                    >
                      {isOn && <Check size={11} />}
                      {person}
                    </button>
                  );
                })}
              </div>
            </div>
          );
        })}
      </div>
    </WorkspaceDialog>
  );
}

interface ImportRepliesDialogProps {
  open: boolean;
  candidates: BuilderReplyCandidate[];
  onApply: (selectedIds: string[]) => void;
  onClose: () => void;
}

export function ImportRepliesDialog({ open, candidates, onApply, onClose }: ImportRepliesDialogProps) {
  const toast = useToast();
  const [selected, setSelected] = useState<Set<string>>(() => new Set(candidates.map((c) => c.id)));

  if (!open) return null;

  const toggle = (id: string) => {
    setSelected((prev) => {
      const next = new Set(prev);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });
  };

  return (
    <WorkspaceDialog
      eyebrow="Shipyard Intake"
      title="Import Builder Replies (PCF Package)"
      wide
      onClose={onClose}
      actions={
        <button
          type="button"
          className="nbButton nbButton--primary"
          disabled={selected.size === 0}
          onClick={() => {
            onApply(Array.from(selected));
            toast.success(`Imported ${selected.size} builder reply package(s) and advanced rounds.`);
            onClose();
          }}
        >
          <DownloadCloud size={13} />
          Apply {selected.size} Reply File(s)
        </button>
      }
    >
      <p style={{ color: 'var(--nb-muted-1)' }}>
        Preview yard PCF replies matched by drawing code. Applying updates open comment counts, increments round, and transitions <code className="nbMono">Waiting Reply → Reviewing</code>.
      </p>
      <div className="paDialogList">
        {candidates.map((item) => {
          const checked = selected.has(item.id);
          return (
            <label key={item.id} className="paDialogRow" style={{ cursor: 'pointer' }}>
              <div style={{ display: 'flex', alignItems: 'flex-start', gap: 10, minWidth: 0 }}>
                <input
                  type="checkbox"
                  className="nbCheckbox"
                  style={{ marginTop: 3 }}
                  checked={checked}
                  onChange={() => toggle(item.id)}
                />
                <div style={{ minWidth: 0 }}>
                  <div style={{ display: 'flex', alignItems: 'center', gap: 6, flexWrap: 'wrap' }}>
                    <span className="paChipCode">#{item.customId}</span>
                    <strong style={{ fontSize: 12 }}>{item.drawingNo}</strong>
                    <span className="nbTag nbTag--accent">Rd {item.round}</span>
                  </div>
                  <div style={{ fontSize: 12, fontWeight: 600, marginTop: 2 }}>{item.title}</div>
                  <div style={{ fontSize: 11, color: 'var(--nb-muted-1)', marginTop: 2 }}>{item.replySummary}</div>
                </div>
              </div>
              <div style={{ textAlign: 'right', flexShrink: 0 }}>
                <span className="nbLabel">Open Cmt</span>
                <div className="nbMono" style={{ fontWeight: 700, color: 'var(--nb-accent-ink)' }}>
                  {item.remainingOpen} / {item.totalComments}
                </div>
              </div>
            </label>
          );
        })}
      </div>
    </WorkspaceDialog>
  );
}

interface DeleteConfirmDialogProps {
  drawing: DemoDrawing | null;
  onConfirm: (drawingId: string) => void;
  onClose: () => void;
}

export function DeleteConfirmDialog({ drawing, onConfirm, onClose }: DeleteConfirmDialogProps) {
  const toast = useToast();
  if (!drawing) return null;

  return (
    <WorkspaceDialog
      eyebrow="Confirm Removal"
      title={`Remove #${drawing.customId} · ${drawing.drawingNo}?`}
      onClose={onClose}
      actions={
        <button
          type="button"
          className="nbButton nbButton--danger"
          onClick={() => {
            onConfirm(drawing.id);
            toast.info(`Removed #${drawing.customId} from Inventory.`);
            onClose();
          }}
        >
          <Trash2 size={13} />
          Delete Drawing
        </button>
      }
    >
      <p style={{ lineHeight: 1.5, color: 'var(--nb-ink-2)' }}>
        You are about to remove <strong>{drawing.title}</strong> from this workspace demo. This action can be restored by refreshing the page.
      </p>
    </WorkspaceDialog>
  );
}
