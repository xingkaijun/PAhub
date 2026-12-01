import React, { useEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { Download, Ship, X } from 'lucide-react';
import { format } from 'date-fns';
import { pcfApi, type PendingReply, type SendBatch } from '../services/api/pcfApi';

const when = (iso: string | null) => {
  if (!iso) return '-';
  const date = new Date(iso);
  return Number.isNaN(date.getTime()) ? iso : format(date, 'yyyy-MM-dd HH:mm');
};
const waitClass = (days: number | null) => days === null ? 'text-slate-400' : days >= 14 ? 'bg-rose-50 text-rose-700' : days >= 7 ? 'bg-amber-50 text-amber-800' : 'bg-slate-50 text-slate-600';

function saveBlob(blob: Blob, filename: string) {
  const url = URL.createObjectURL(blob);
  const link = document.createElement('a');
  link.href = url; link.download = filename;
  document.body.appendChild(link); link.click(); link.remove();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}

/** Project-wide shipyard overview: drawings still waiting for a reply, and past Send All archives. */
export const ShipyardPanel: React.FC<{ projectId: string; canDownload: boolean; buttonClassName: string }> = ({ projectId, canDownload, buttonClassName }) => {
  const [open, setOpen] = useState(false);
  const [tab, setTab] = useState<'waiting' | 'history'>('waiting');
  const [pending, setPending] = useState<PendingReply[] | null>(null);
  const [batches, setBatches] = useState<SendBatch[] | null>(null);
  const [message, setMessage] = useState('');
  const [busyBatch, setBusyBatch] = useState('');
  const dialog = useRef<HTMLElement>(null);

  useEffect(() => {
    if (!open) return;
    const controller = new AbortController();
    setMessage(''); setPending(null); setBatches(null);
    pcfApi.listPending(projectId, controller.signal).then(setPending).catch(error => { if (!controller.signal.aborted) setMessage(error?.message || 'Could not load the waiting list'); });
    if (canDownload) pcfApi.listBatches(projectId, controller.signal).then(setBatches).catch(error => { if (!controller.signal.aborted) setMessage(error?.message || 'Could not load the Send All history'); });
    const onKeyDown = (event: KeyboardEvent) => { if (event.key === 'Escape') setOpen(false); };
    document.addEventListener('keydown', onKeyDown);
    dialog.current?.focus();
    return () => { controller.abort(); document.removeEventListener('keydown', onKeyDown); };
  }, [open, projectId, canDownload]);

  const download = async (batch: SendBatch) => {
    setBusyBatch(batch.batchId); setMessage('');
    try {
      const { blob, filename } = await pcfApi.exportBatch(projectId, {
        drawingIds: batch.drawingIds, batchId: batch.batchId,
        clientId: localStorage.getItem('pahub.clientId') || 'send-all',
        clientName: localStorage.getItem('pahub.clientName') || 'PAPC Send All',
      });
      saveBlob(blob, filename);
    } catch (error: any) { setMessage(error?.message || 'Download failed'); }
    finally { setBusyBatch(''); }
  };

  const oldest = pending?.reduce((max, row) => Math.max(max, row.daysWaiting ?? 0), 0) ?? 0;
  const tabClass = (active: boolean) => `rounded-full px-4 py-1.5 text-[10px] font-black uppercase tracking-widest ${active ? 'bg-teal-700 text-white' : 'bg-slate-100 text-slate-500 hover:bg-slate-200'}`;

  return <>
    <button onClick={() => setOpen(true)} className={buttonClassName} title="Drawings waiting for a shipyard reply, and earlier Send All archives"><Ship size={14} />Shipyard</button>
    {open && createPortal(<div className="fixed inset-0 z-[2147483000] flex items-center justify-center overflow-y-auto bg-slate-950/55 p-4 backdrop-blur-[2px]" onClick={event => { if (event.target === event.currentTarget) setOpen(false); }}>
      <section ref={dialog} tabIndex={-1} role="dialog" aria-modal="true" aria-labelledby="shipyard-title" className="builder-replies-dialog flex max-h-[min(88dvh,900px)] w-full max-w-5xl flex-col overflow-hidden rounded-2xl border shadow-2xl outline-none">
        <header className="flex shrink-0 items-center justify-between border-b border-slate-200 px-6 py-4 dark:border-slate-700">
          <div>
            <h2 id="shipyard-title" className="text-sm font-black uppercase tracking-widest text-slate-800 dark:text-slate-100">Shipyard</h2>
            <p className="mt-1 text-xs text-slate-500 dark:text-slate-400">{tab === 'waiting' ? (pending ? `${pending.length} drawing(s) waiting for a reply${pending.length ? `, longest ${oldest} day(s)` : ''}.` : 'Loading...') : 'Send All archives can be downloaded again at any time.'}</p>
          </div>
          <button aria-label="Close" onClick={() => setOpen(false)} className="rounded-lg p-2 text-slate-500 hover:bg-slate-100 dark:text-slate-300 dark:hover:bg-slate-800"><X size={18} /></button>
        </header>
        <div className="min-h-0 space-y-4 overflow-auto overscroll-contain p-6">
          <div className="flex gap-2">
            <button className={tabClass(tab === 'waiting')} onClick={() => setTab('waiting')}>Waiting for reply{pending ? ` (${pending.length})` : ''}</button>
            {canDownload && <button className={tabClass(tab === 'history')} onClick={() => setTab('history')}>Send All history{batches ? ` (${batches.length})` : ''}</button>}
          </div>
          {message && <p role="alert" className="text-sm text-rose-600">{message}</p>}
          {tab === 'waiting' && pending && (pending.length === 0
            ? <p className="py-8 text-center text-sm text-slate-400">No drawing is waiting for a reply.</p>
            : <div className="overflow-x-auto rounded-xl border border-slate-100"><table className="w-full text-left text-xs">
              <thead className="bg-slate-50 text-[10px] uppercase tracking-wider text-slate-500"><tr>{['Drawing', 'Discipline', 'Round', 'Exported', 'Waiting', 'Exported by'].map(x => <th key={x} className="whitespace-nowrap px-3 py-2">{x}</th>)}</tr></thead>
              <tbody>{pending.map(row => <tr key={row.drawingId} className="border-t border-slate-100">
                <td className="px-3 py-2"><span className="font-bold">{row.customId || row.drawingNo}</span>{row.title ? <span className="ml-2 text-slate-500">{row.title}</span> : null}</td>
                <td className="px-3 py-2">{row.discipline || '-'}</td>
                <td className="px-3 py-2">{row.round || '-'}</td>
                <td className="whitespace-nowrap px-3 py-2">{row.exportedAt ? when(row.exportedAt) : <span className="text-slate-400">No export on record</span>}</td>
                <td className="px-3 py-2"><span className={`rounded px-1.5 py-0.5 font-bold ${waitClass(row.daysWaiting)}`}>{row.daysWaiting === null ? '-' : row.daysWaiting + ' d'}</span></td>
                <td className="px-3 py-2">{row.exportedBy || '-'}</td>
              </tr>)}</tbody></table></div>)}
          {tab === 'history' && canDownload && batches && (batches.length === 0
            ? <p className="py-8 text-center text-sm text-slate-400">No Send All archive yet.</p>
            : <div className="overflow-x-auto rounded-xl border border-slate-100"><table className="w-full text-left text-xs">
              <thead className="bg-slate-50 text-[10px] uppercase tracking-wider text-slate-500"><tr>{['Created', 'File', 'With PCF', 'Skipped', ''].map(x => <th key={x} className="whitespace-nowrap px-3 py-2">{x}</th>)}</tr></thead>
              <tbody>{batches.map(batch => <tr key={batch.batchId} className="border-t border-slate-100">
                <td className="whitespace-nowrap px-3 py-2">{when(batch.createdAt)}</td>
                <td className="max-w-80 truncate px-3 py-2" title={batch.filename}>{batch.filename}</td>
                <td className="px-3 py-2">{batch.exported}</td>
                <td className="px-3 py-2">{batch.skipped}</td>
                <td className="whitespace-nowrap px-3 py-2"><button disabled={!!busyBatch} onClick={() => download(batch)} className="inline-flex items-center gap-1 text-teal-700 underline disabled:opacity-50"><Download size={12} />{busyBatch === batch.batchId ? 'Packing...' : 'Download again'}</button></td>
              </tr>)}</tbody></table></div>)}
        </div>
      </section>
    </div>, document.body)}
  </>;
};
