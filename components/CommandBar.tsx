import React, { useState } from 'react';
import { Terminal, Send } from 'lucide-react';
import { useStore } from '../store';
import { DrawingStatus } from '../types';
import { useToast } from './nbins/Toast';

export type ManualOwnershipField = 'comments' | 'version' | 'round';
const ADMIN_REQUIRED = 'Administrator permission required';

const QUICK_COMMANDS = [
  { cmd: '@001 #urgent Recheck detail', hint: 'Log Remark' },
  { cmd: '@R 001,002', hint: 'Batch Status' },
  { cmd: '@001 c:11/1', hint: 'Comments (Manual)' },
  { cmd: 'show:piping', hint: 'Filter Query' },
] as const;

// UI ownership guard: PCF owns its summary fields, and the server owns round transitions.
// Returning a message means the whole command must be blocked (including mixed batches).
export function manualFieldBlockMessage(
  drawings: Array<{ hasPcf?: boolean; customId?: string }>,
  field: ManualOwnershipField
): string | null {
  const hasPcf = drawings.some(d => d.hasPcf === true);
  if (field === 'round') {
    return hasPcf
      ? 'The current round is managed by the PCF and cannot be edited manually.'
      : 'The current round is managed by server status changes and cannot be edited manually.';
  }
  if (!hasPcf) return null;
  return field === 'comments'
    ? 'The comment count is managed by the PCF and cannot be edited manually.'
    : 'The version is managed by the PCF and cannot be edited manually.';
}

export interface CommandBarProps {
  onFlashDrawings?: (ids: string[]) => void;
  onResetFilters?: () => void;
}

export const CommandBar: React.FC<CommandBarProps> = ({ onFlashDrawings, onResetFilters }) => {
  const [input, setInput] = useState('');
  const toast = useToast();
  const {
    activeProjectId,
    data,
    addRemark,
    deleteRemark,
    updateDrawing,
    batchUpdateDrawings,
    setFilterQuery,
    isEditMode,
  } = useStore();
  const kjxCanCommand = useStore(state => state.session?.mode !== 'kjx' || state.can('bulk.command'));
  const activeProject = data.projects.find(p => p.id === activeProjectId);

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    const trimmedInput = input.trim();
    if (!trimmedInput || !activeProjectId || !activeProject) return;

    // 0. Global Filter Commands (No @ prefix needed)
    // Relaxed regex to allow spaces: "show : kevin"
    const filterMatch = trimmedInput.match(/^(show|ls)\s*[:：]\s*(.+)$/i);
    if (filterMatch) {
      const q = filterMatch[2].trim();
      setFilterQuery(q);
      setInput('');
      toast.info(`Filtered Inventory by "${q}"`);
      return;
    }

    if (/^(reset|clr|clear)$/i.test(trimmedInput)) {
      if (onResetFilters) onResetFilters();
      else setFilterQuery('');
      setInput('');
      toast.info('Cleared Inventory filters.');
      return;
    }

    if (!trimmedInput.startsWith('@')) return;

    // Every terminal command changes the project or its drawings: administrators only.
    if (!isEditMode) {
      toast.error(ADMIN_REQUIRED);
      return;
    }

    // 1. Batch Status Update Detection (@R, @W, @A)
    const batchMatch = trimmedInput.match(/^@([RWA])\s+(.*)$/i);
    if (batchMatch) {
      const [, cmd, idString] = batchMatch;
      const statusMap: Record<string, DrawingStatus> = {
        r: 'Reviewing',
        w: 'Waiting Reply',
        a: 'Approved',
      };
      const targetStatus = statusMap[cmd.toLowerCase()];
      const targetIds = idString.split(/[,，\s]+/).map(s => s.trim()).filter(Boolean);

      const matchedIds: string[] = [];
      targetIds.forEach(id => {
        const drawing = activeProject.drawings.find(
          d =>
            d.customId.toLowerCase() === id.toLowerCase() ||
            d.drawingNo.toLowerCase() === id.toLowerCase()
        );
        if (drawing) {
          updateDrawing(drawing.id, { status: targetStatus });
          matchedIds.push(drawing.id);
        }
      });
      if (matchedIds.length > 0) {
        onFlashDrawings?.(matchedIds);
        setInput('');
        toast.success(`Updated ${matchedIds.length} drawing(s) to ${targetStatus}.`);
        return;
      }
    }

    // 2. Generic Multi-Target Command Parsing
    const genericMatch = trimmedInput.match(/^@(.+?)\s+(.*)$/);
    if (genericMatch) {
      const [, idPart, actionPart] = genericMatch;

      const targetIds = idPart.split(/[,，\s]+/).map(s => s.trim()).filter(Boolean);
      const validDrawings = targetIds
        .map(id =>
          activeProject.drawings.find(
            d =>
              d.customId.toLowerCase() === id.toLowerCase() ||
              d.drawingNo.toLowerCase() === id.toLowerCase() ||
              d.drawingNo.toLowerCase().includes(id.toLowerCase())
          )
        )
        .filter((d): d is NonNullable<typeof d> => !!d);

      if (validDrawings.length > 0) {
        let actionHandled = false;
        const matchedIds = validDrawings.map(d => d.id);

        // A. Comment Counts: c:10/2
        const commentMatch = actionPart.match(/^c[:：](\d+)\/(\d+)$/i);
        if (commentMatch) {
          const blocked = manualFieldBlockMessage(validDrawings, 'comments');
          if (blocked) {
            toast.error(blocked);
            return;
          }
          const [, total, open] = commentMatch;
          validDrawings.forEach(d =>
            updateDrawing(d.id, {
              manualCommentsCount: parseInt(total, 10),
              manualOpenCommentsCount: parseInt(open, 10),
            })
          );
          actionHandled = true;
          toast.success(`Set comments to ${total}/${open} on ${validDrawings.length} drawing(s).`);
        }

        // B. Version/Round: v:3 or rd:A
        const overrideMatch = actionPart.match(/^(v|rd)[:：](.+)$/i);
        if (!actionHandled && overrideMatch) {
          const [, type, value] = overrideMatch;
          if (type.toLowerCase() === 'rd') {
            // Round changes always come from the server transition (or PCF when present).
            toast.error(manualFieldBlockMessage(validDrawings, 'round') || 'Round cannot be edited manually.');
            return;
          }
          const blocked = manualFieldBlockMessage(validDrawings, 'version');
          if (blocked) {
            toast.error(blocked);
            return;
          }
          const nextVer = value.trim();
          validDrawings.forEach(d => updateDrawing(d.id, { version: nextVer }));
          actionHandled = true;
          toast.success(`Updated version to ${nextVer} on ${validDrawings.length} drawing(s).`);
        }

        // B2. Due Date: due:2026-02-15 OR dl:02-15
        const dueMatch = actionPart.match(/^(due|dl)[:：](.+)$/i);
        if (!actionHandled && dueMatch) {
          const [, , val] = dueMatch;
          let dateStr = val.trim();
          if (/^\d{1,2}[-./]\d{1,2}$/.test(dateStr)) {
            dateStr = `${new Date().getFullYear()}-${dateStr.replace(/[.]/g, '-')}`;
          }

          const date = new Date(dateStr);
          if (!isNaN(date.getTime())) {
            validDrawings.forEach(d => updateDrawing(d.id, { reviewDeadline: date.toISOString() }));
            actionHandled = true;
            toast.success(`Updated review deadline on ${validDrawings.length} drawing(s).`);
          } else {
            toast.error(`Invalid Date Format: ${val}`);
            return;
          }
        }

        // C. Tagging: #Tag or -#Tag
        const tagMatch = actionPart.match(/^(-?)#(.+)$/);
        if (!actionHandled && tagMatch) {
          const [, modifier, tagName] = tagMatch;
          const isRemove = modifier === '-';
          const fullTag = `#${tagName.trim()}`;
          validDrawings.forEach(d => {
            if (isRemove) {
              (d.remarks || []).filter(r => r.content === fullTag).forEach(r => deleteRemark(d.id, r.id));
            } else {
              addRemark(d.id, fullTag);
            }
          });
          actionHandled = true;
          toast.info(
            isRemove
              ? `Removed ${fullTag} from ${validDrawings.length} drawing(s).`
              : `Tagged ${fullTag} on ${validDrawings.length} drawing(s).`
          );
        }

        // E. Assignees: to:Name, add:Name, rm:Name
        const assignMatch = actionPart.match(/^(assign|to|add|plus|rm|drop)[:：]\s*(.+)$/i);
        if (!actionHandled && assignMatch) {
          const [, cmd, namesStr] = assignMatch;
          const names = namesStr.split(/[,，\s]+/).map(n => n.trim()).filter(Boolean);
          const command = cmd.toLowerCase();

          const updates = validDrawings.map(d => {
            let newAssignees = [...(d.assignees || [])];

            if (command === 'assign' || command === 'to') {
              newAssignees = names;
            } else if (command === 'add' || command === 'plus') {
              names.forEach(name => {
                if (!newAssignees.some(a => a.toLowerCase() === name.toLowerCase())) {
                  newAssignees.push(name);
                }
              });
            } else if (command === 'rm' || command === 'drop') {
              newAssignees = newAssignees.filter(a => !names.some(n => n.toLowerCase() === a.toLowerCase()));
            }
            return { id: d.id, changes: { assignees: newAssignees } };
          });

          batchUpdateDrawings(updates);
          actionHandled = true;
          toast.success(`Updated reviewers on ${validDrawings.length} drawing(s).`);
        }

        // D. Default: Add Remark (if none of above matched, and it's not empty)
        if (!actionHandled && actionPart.trim()) {
          validDrawings.forEach(d => addRemark(d.id, actionPart.trim()));
          actionHandled = true;
          toast.success(`Logged remark on ${validDrawings.length} drawing(s).`);
        }

        if (actionHandled) {
          onFlashDrawings?.(matchedIds);
          setInput('');
          return;
        }
      }

      // Fallback: when idPart matches no drawing, check assignee batch mode:
      // @AssigneeName add:customId1 customId2 OR @AssigneeName rm:customId1 customId2
      if (validDrawings.length === 0) {
        const assigneeBatchMatch = actionPart.match(/^(add|rm)[:：]\s*(.+)$/i);
        if (assigneeBatchMatch) {
          const assigneeName = idPart;
          const action = assigneeBatchMatch[1].toLowerCase();
          const batchTargetIds = assigneeBatchMatch[2].split(/[,，\s]+/).map(s => s.trim()).filter(Boolean);

          const updates: { id: string; changes: Partial<typeof activeProject.drawings[0]> }[] = [];
          activeProject.drawings.forEach(d => {
            if (d.customId && batchTargetIds.some(id => id.toLowerCase() === d.customId.toLowerCase())) {
              const current = d.assignees || [];
              let newAssignees = [...current];

              if (action === 'add') {
                if (!current.some(a => a.toLowerCase() === assigneeName.toLowerCase())) {
                  newAssignees.push(assigneeName);
                }
              } else if (action === 'rm') {
                newAssignees = current.filter(a => a.toLowerCase() !== assigneeName.toLowerCase());
              }

              if (newAssignees.length !== current.length) {
                updates.push({ id: d.id, changes: { assignees: newAssignees } });
              }
            }
          });

          if (updates.length > 0) {
            batchUpdateDrawings(updates);
            onFlashDrawings?.(updates.map(u => u.id));
            setInput('');
            toast.success(`Updated ${assigneeName} across ${updates.length} drawing(s).`);
            return;
          }
        }

        toast.error(`No matching drawing found for "${idPart}".`);
        return;
      }
    }

    toast.error('Command format: @001 remark | @001 c:10/2 | @R 001,002');
  };

  if (!kjxCanCommand) return null;

  return (
    <section className={`paTerminal nbCard nbRise no-print${!isEditMode ? ' isReadOnly' : ''}`} aria-label="Command Terminal">
      <form className="paTerminalForm" onSubmit={handleSubmit}>
        <span className="paTerminalIcon" aria-hidden="true">
          <Terminal size={14} />
        </span>
        <input
          type="text"
          className="paTerminalInput"
          value={input}
          onChange={e => setInput(e.target.value)}
          placeholder={
            isEditMode
              ? 'Terminal: @001 #urgent Note OR @R 001,002 OR @001 c:11/1 OR show:piping'
              : 'Terminal read-only in Reviewer mode (use show:query or sign in as Admin)'
          }
          title={!isEditMode ? ADMIN_REQUIRED : undefined}
        />
        <button
          type="submit"
          className="nbButton nbButton--primary"
          disabled={!input.trim()}
          title={!isEditMode ? ADMIN_REQUIRED : 'Execute Command'}
        >
          <Send size={13} />
          Execute
        </button>
      </form>

      <div className="paTerminalHints">
        <span className="paTerminalHintLabel">Try Command:</span>
        {QUICK_COMMANDS.map(item => (
          <button
            key={item.cmd}
            type="button"
            className="paTerminalChip"
            onClick={() => setInput(item.cmd)}
          >
            <code>{item.cmd}</code>
            <span>{item.hint}</span>
          </button>
        ))}
      </div>
    </section>
  );
};
