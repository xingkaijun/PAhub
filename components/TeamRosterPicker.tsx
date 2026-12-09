import React, { useEffect, useId, useRef, useState } from 'react';
import { ChevronDown, Search, X } from 'lucide-react';
import { teamDirectory, type DirectoryResult } from '../services/api/teamApi';
import type { Reviewer } from '../types';

export function TeamRosterPicker({ projectId, selected, directory, disabled, onAdd, onRemove }: {
  projectId?: string;
  selected: Reviewer[];
  directory: boolean;
  disabled?: boolean;
  onAdd: (person: Reviewer) => void;
  onRemove: (person: Reviewer) => Promise<void> | void;
}) {
  const [open, setOpen] = useState(false);
  const [query, setQuery] = useState('');
  const [result, setResult] = useState<DirectoryResult>();
  const [retry, setRetry] = useState(0);
  const [busy, setBusy] = useState(false);
  const root = useRef<HTMLDivElement>(null);
  const trigger = useRef<HTMLButtonElement>(null);
  const search = useRef<HTMLInputElement>(null);
  const panelId = useId();
  const headingId = useId();

  useEffect(() => {
    if (!directory || disabled) return;
    const controller = new AbortController();
    setResult(undefined);
    teamDirectory('', controller.signal, projectId, 'membership').then(value => {
      if (!controller.signal.aborted) setResult(value);
    }).catch(() => {
      if (!controller.signal.aborted) setResult({ ok: false, fallback: true });
    });
    return () => controller.abort();
  }, [directory, projectId, retry, disabled]);

  useEffect(() => {
    setOpen(false);
    setQuery('');
  }, [projectId, disabled]);

  useEffect(() => {
    if (!open) return;
    search.current?.focus();
    const outside = (event: PointerEvent) => {
      if (!root.current?.contains(event.target as Node)) setOpen(false);
    };
    document.addEventListener('pointerdown', outside);
    return () => document.removeEventListener('pointerdown', outside);
  }, [open]);

  const people = directory && result?.ok ? result.users : selected;
  const filter = query.trim().toLocaleLowerCase();
  const matches = people.filter(person =>
    [person.name, 'title' in person ? person.title : '', 'disciplines' in person ? String(person.disciplines) : '']
      .join(' ')
      .toLocaleLowerCase()
      .includes(filter)
  );

  const remove = async (person: Reviewer) => {
    if (busy || disabled) return;
    setBusy(true);
    try {
      await onRemove(person);
    } finally {
      setBusy(false);
    }
  };

  return (
    <div
      ref={root}
      className="paRosterRoot"
      onBlur={event => {
        if (!event.currentTarget.contains(event.relatedTarget as Node | null)) setOpen(false);
      }}
      onKeyDown={event => {
        if (event.key === 'Escape') {
          event.preventDefault();
          setOpen(false);
          trigger.current?.focus();
        }
      }}
    >
      <button
        ref={trigger}
        type="button"
        disabled={disabled || busy}
        aria-haspopup="dialog"
        aria-expanded={open}
        aria-controls={open ? panelId : undefined}
        aria-label="Select team members"
        className="paRosterTrigger"
        onClick={() => setOpen(value => !value)}
      >
        <span>{selected.length} selected · Team members</span>
        <ChevronDown size={14} className="paRosterTriggerIcon" aria-hidden="true" />
      </button>

      <div className="paRosterChips" aria-label="Selected team members">
        {selected.map(person => (
          <span key={person.id} className="paRosterChip">
            <span className="paRosterChipName" title={person.name}>{person.name}</span>
            <button
              type="button"
              disabled={disabled || busy}
              aria-label={'Remove member ' + person.name}
              onClick={() => void remove(person)}
              className="paRosterChipRemove"
            >
              <X size={12} aria-hidden="true" />
            </button>
          </span>
        ))}
        {!selected.length && <p className="paRosterEmpty">No members selected.</p>}
      </div>

      {open && (
        <div
          id={panelId}
          role="dialog"
          aria-labelledby={headingId}
          aria-busy={busy}
          className="paRosterDialog nbCard"
        >
          <h3 id={headingId} className="nbLabel paConfigLabel paRosterDialogHeading">Team members</h3>
          <div className="paRosterSearchWrap">
            <Search size={13} className="paRosterSearchIcon" aria-hidden="true" />
            <input
              ref={search}
              aria-label="Search team members"
              value={query}
              onChange={event => setQuery(event.target.value)}
              className="paConfigControl paRosterSearchInput"
              placeholder="Search name, discipline or title"
            />
          </div>
          <p className="paRosterHint">Space toggles a checkbox · Escape closes</p>

          {directory && !result && (
            <p role="status" className="paRosterStatus">Loading directory…</p>
          )}
          {directory && result && !result.ok && (
            <div role="status" className="paRosterStatus paRosterStatus--warn">
              Directory unavailable. Existing members are retained.
              <button
                type="button"
                onClick={() => setRetry(value => value + 1)}
                className="nbLinkButton paRosterRetryBtn"
              >
                Retry directory
              </button>
            </div>
          )}

          <div className="paRosterOptions">
            {matches.map(person => {
              const checked = selected.some(member => member.id === person.id);
              return (
                <label key={person.id} className="paRosterOption">
                  <input
                    type="checkbox"
                    checked={checked}
                    disabled={disabled || busy}
                    aria-label={person.name}
                    onChange={() => (checked ? void remove(person) : onAdd({ id: person.id, name: person.name }))}
                    className="nbCheckbox"
                  />
                  <span className="paRosterOptionMeta">
                    <span className="paRosterOptionName">{person.name}</span>
                    {'disciplines' in person && (
                      <span className="paRosterOptionTitle">
                        {[person.title, person.disciplines.join(' / ')].filter(Boolean).join(' · ')}
                      </span>
                    )}
                  </span>
                </label>
              );
            })}
            {!matches.length && (!directory || result?.ok) && (
              <p className="paRosterStatus">No matching people.</p>
            )}
          </div>

          <button
            type="button"
            onClick={() => {
              setOpen(false);
              trigger.current?.focus();
            }}
            className="nbButton paRosterDoneBtn"
          >
            Done
          </button>
        </div>
      )}
    </div>
  );
}
