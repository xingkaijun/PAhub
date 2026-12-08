import React, { useState } from 'react';
import { useStore } from '../store';

const show = (value: unknown): string => {
  if (value === null || value === undefined || value === '') return '—';
  if (Array.isArray(value)) return value.length ? value.map(show).join(', ') : '—';
  if (typeof value === 'object') return JSON.stringify(value).slice(0, 40);
  return String(value).slice(0, 40);
};

/** Save-conflict banner: what was lost, and one click to put the user's own values back. */
export function SaveConflictNotice({ variant }: { variant: 'nb' | 'legacy' }) {
  const conflict = useStore(state => state.saveConflict);
  const clear = useStore(state => state.clearSaveConflict);
  const keepMine = useStore(state => state.keepMyConflictValues);
  const [busy, setBusy] = useState(false);
  if (!conflict) return null;
  const mine = conflict.mine || [];
  const legacy = variant === 'legacy';
  return (
    <div role="alert" data-testid="save-conflict"
      className={legacy ? 'flex items-start justify-between gap-3 rounded-xl border border-amber-200 bg-amber-50 px-4 py-2 text-xs font-semibold text-amber-900' : 'paNoticeBar paNoticeBar--warn'}>
      <span>
        {conflict.message}
        {mine.length > 0 && (
          <span style={{ display: 'block', marginTop: 4, fontWeight: 500 }}>
            {mine.slice(0, 6).map(v => `${v.label} ${v.field}: yours ${show(v.mine)} · now ${show(v.theirs)}`).join(' | ')}
            {mine.length > 6 ? ` | +${mine.length - 6} more` : ''}
          </span>
        )}
      </span>
      <span style={{ display: 'inline-flex', gap: 6, alignItems: 'center', flexShrink: 0 }}>
        {mine.length > 0 && (
          <button type="button" disabled={busy}
            className={legacy ? 'rounded border border-amber-300 bg-white px-2 py-1 text-amber-900 hover:bg-amber-100' : 'nbButton'}
            title="Put your values back on top of the latest version and save now"
            onClick={async () => { setBusy(true); try { await keepMine(); } finally { setBusy(false); } }}>
            {busy ? 'Saving…' : 'Keep mine'}
          </button>
        )}
        <button type="button" className={legacy ? 'shrink-0 rounded px-2 py-1 text-amber-800 hover:bg-white/70' : 'paNoticeClose'} onClick={clear} aria-label="Dismiss save conflict">×</button>
      </span>
    </div>
  );
}
