import React, { useEffect, useState } from 'react';
import { Download, Ship } from 'lucide-react';
import { format } from 'date-fns';
import { pcfApi, type PendingReply, type SendBatch } from '../services/api/pcfApi';
import { WorkspaceDialog } from './nbins/WorkspaceDialog';
import { EmptyState } from './nbins/EmptyState';
import { SkeletonRows } from './nbins/Skeleton';

const when = (iso: string | null) => {
  if (!iso) return '-';
  const date = new Date(iso);
  return Number.isNaN(date.getTime()) ? iso : format(date, 'yyyy-MM-dd HH:mm');
};

const waitToneClass = (days: number | null) => {
  if (days === null) return 'statusBadge statusBadge--neutral';
  if (days >= 14) return 'statusBadge statusBadge--danger';
  if (days >= 7) return 'statusBadge statusBadge--warn';
  return 'statusBadge statusBadge--neutral';
};

function saveBlob(blob: Blob, filename: string) {
  const url = URL.createObjectURL(blob);
  const link = document.createElement('a');
  link.href = url;
  link.download = filename;
  document.body.appendChild(link);
  link.click();
  link.remove();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}

/** Project-wide shipyard overview: drawings still waiting for a reply, and past Send All archives. */
export const ShipyardPanel: React.FC<{ projectId: string; canDownload: boolean; buttonClassName?: string }> = ({
  projectId,
  canDownload,
  buttonClassName,
}) => {
  const [open, setOpen] = useState(false);
  const [tab, setTab] = useState<'waiting' | 'history'>('waiting');
  const [pending, setPending] = useState<PendingReply[] | null>(null);
  const [batches, setBatches] = useState<SendBatch[] | null>(null);
  const [message, setMessage] = useState('');
  const [busyBatch, setBusyBatch] = useState('');

  useEffect(() => {
    if (!open) return;
    const controller = new AbortController();
    setMessage('');
    setPending(null);
    setBatches(null);
    pcfApi
      .listPending(projectId, controller.signal)
      .then(setPending)
      .catch(error => {
        if (!controller.signal.aborted) setMessage(error?.message || 'Could not load the waiting list');
      });
    if (canDownload) {
      pcfApi
        .listBatches(projectId, controller.signal)
        .then(setBatches)
        .catch(error => {
          if (!controller.signal.aborted) setMessage(error?.message || 'Could not load the Send All history');
        });
    }
    return () => {
      controller.abort();
    };
  }, [open, projectId, canDownload]);

  const download = async (batch: SendBatch) => {
    setBusyBatch(batch.batchId);
    setMessage('');
    try {
      const { blob, filename } = await pcfApi.exportBatch(projectId, {
        drawingIds: batch.drawingIds,
        batchId: batch.batchId,
        clientId: localStorage.getItem('pahub.clientId') || 'send-all',
        clientName: localStorage.getItem('pahub.clientName') || 'PAPC Send All',
      });
      saveBlob(blob, filename);
    } catch (error: any) {
      setMessage(error?.message || 'Download failed');
    } finally {
      setBusyBatch('');
    }
  };

  const oldest = pending?.reduce((max, row) => Math.max(max, row.daysWaiting ?? 0), 0) ?? 0;
  const summaryText =
    tab === 'waiting'
      ? pending
        ? `${pending.length} drawing(s) waiting for a reply${pending.length ? `, longest ${oldest} day(s)` : ''}.`
        : 'Loading waiting list...'
      : 'Send All archives can be downloaded again at any time.';

  return (
    <>
      <button
        type="button"
        onClick={() => setOpen(true)}
        className={buttonClassName || 'nbButton'}
        title="Drawings waiting for a shipyard reply, and earlier Send All archives"
      >
        <Ship size={14} aria-hidden="true" />
        Shipyard
      </button>

      {open && (
        <WorkspaceDialog
          wide
          eyebrow="Shipyard Overview"
          title="Shipyard"
          cancelLabel="Close"
          onClose={() => setOpen(false)}
        >
          <div className="nbCard paShipyardSummary">
            <p className="paShipyardSummaryText">{summaryText}</p>
            <div className="modeButtons" role="tablist" aria-label="Shipyard views">
              <button
                type="button"
                role="tab"
                aria-selected={tab === 'waiting'}
                className={`modeButton${tab === 'waiting' ? ' isActive' : ''}`}
                onClick={() => setTab('waiting')}
              >
                <span>Waiting for reply</span>
                {pending && <span className={`modeButtonCount${pending.length ? ' hasCount' : ''}`}>{pending.length}</span>}
              </button>
              {canDownload && (
                <button
                  type="button"
                  role="tab"
                  aria-selected={tab === 'history'}
                  className={`modeButton${tab === 'history' ? ' isActive' : ''}`}
                  onClick={() => setTab('history')}
                >
                  <span>Send All history</span>
                  {batches && <span className={`modeButtonCount${batches.length ? ' hasCount' : ''}`}>{batches.length}</span>}
                </button>
              )}
            </div>
          </div>

          {message && (
            <div role="alert" className="alert error">
              {message}
            </div>
          )}

          {tab === 'waiting' && !pending && !message && (
            <div className="nbCard paShipyardTableCard" role="status" aria-label="Loading waiting list">
              <div className="tableWrap">
                <table className="paShipyardTable">
                  <thead>
                    <tr>
                      {['Drawing', 'Discipline', 'Round', 'Exported', 'Waiting', 'Exported by'].map(label => (
                        <th key={label}>{label}</th>
                      ))}
                    </tr>
                  </thead>
                  <tbody>
                    <SkeletonRows rows={4} columns={6} />
                  </tbody>
                </table>
              </div>
            </div>
          )}

          {tab === 'waiting' && pending && (
            pending.length === 0 ? (
              <div className="nbCard">
                <EmptyState
                  title="No drawing is waiting for a reply."
                  description="Drawings sent via Send All with Waiting Reply status appear here."
                  icon={<Ship size={22} />}
                />
              </div>
            ) : (
              <div className="nbCard paShipyardTableCard">
                <div className="tableWrap">
                  <table className="paShipyardTable">
                    <thead>
                      <tr>
                        {['Drawing', 'Discipline', 'Round', 'Exported', 'Waiting', 'Exported by'].map(label => (
                          <th key={label}>{label}</th>
                        ))}
                      </tr>
                    </thead>
                    <tbody>
                      {pending.map(row => (
                        <tr key={row.drawingId}>
                          <td>
                            <span className="paShipyardDrawingCode">{row.customId || row.drawingNo}</span>
                            {row.title ? <span className="paShipyardDrawingTitle">{row.title}</span> : null}
                          </td>
                          <td>{row.discipline || '-'}</td>
                          <td className="nbMono">{row.round || '-'}</td>
                          <td className="nbMono">
                            {row.exportedAt ? when(row.exportedAt) : <span className="nbSubline">No export on record</span>}
                          </td>
                          <td>
                            <span className={waitToneClass(row.daysWaiting)}>
                              {row.daysWaiting === null ? '-' : `${row.daysWaiting} d`}
                            </span>
                          </td>
                          <td>{row.exportedBy || '-'}</td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
              </div>
            )
          )}

          {tab === 'history' && canDownload && !batches && !message && (
            <div className="nbCard paShipyardTableCard" role="status" aria-label="Loading Send All history">
              <div className="tableWrap">
                <table className="paShipyardTable">
                  <thead>
                    <tr>
                      {['Created', 'File', 'With PCF', 'Skipped', 'Action'].map(label => (
                        <th key={label}>{label}</th>
                      ))}
                    </tr>
                  </thead>
                  <tbody>
                    <SkeletonRows rows={4} columns={5} />
                  </tbody>
                </table>
              </div>
            </div>
          )}

          {tab === 'history' && canDownload && batches && (
            batches.length === 0 ? (
              <div className="nbCard">
                <EmptyState
                  title="No Send All archive yet."
                  description="Archives exported during Send All are recorded here for re-download."
                  icon={<Download size={22} />}
                />
              </div>
            ) : (
              <div className="nbCard paShipyardTableCard">
                <div className="tableWrap">
                  <table className="paShipyardTable">
                    <thead>
                      <tr>
                        {['Created', 'File', 'With PCF', 'Skipped', ''].map((label, idx) => (
                          <th key={idx}>{label}</th>
                        ))}
                      </tr>
                    </thead>
                    <tbody>
                      {batches.map(batch => (
                        <tr key={batch.batchId}>
                          <td className="nbMono">{when(batch.createdAt)}</td>
                          <td className="paShipyardFileCell" title={batch.filename}>
                            {batch.filename}
                          </td>
                          <td className="nbMono">{batch.exported}</td>
                          <td className="nbMono">{batch.skipped}</td>
                          <td>
                            <button
                              type="button"
                              disabled={!!busyBatch}
                              onClick={() => download(batch)}
                              className="nbLinkButton nbInline"
                            >
                              <Download size={12} aria-hidden="true" />
                              {busyBatch === batch.batchId ? 'Packing...' : 'Download again'}
                            </button>
                          </td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
              </div>
            )
          )}
        </WorkspaceDialog>
      )}
    </>
  );
};
