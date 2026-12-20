import React, { useEffect, useMemo, useRef, useState } from 'react';
import { AlertTriangle, Link2, Search } from 'lucide-react';
import { searchShips } from '../services/api/nbw';
import type { ShipMilestone } from '../types';
import { WorkspaceDialog } from './nbins/WorkspaceDialog';
import {
  evaluateShipCandidate,
  formatShipDate,
  milestoneDifferences,
  SHIP_CANDIDATE_VALIDITY_MS,
  SHIP_MILESTONE_FIELDS,
  SHIP_MILESTONE_LABELS,
} from './useShipSchedules';

export interface ShipLinkDialogProps {
  projectId: string;
  shipIndex: number;
  localShip: ShipMilestone;
  ships: ShipMilestone[];
  onClose: () => void;
  onConfirm: (candidate: ShipMilestone) => void;
}

export function ShipLinkDialog({
  projectId,
  shipIndex,
  localShip,
  ships,
  onClose,
  onConfirm,
}: ShipLinkDialogProps) {
  const [hull, setHull] = useState(localShip.nbwShipId ? '' : localShip.hullNumber || '');
  const [candidates, setCandidates] = useState<ShipMilestone[]>([]);
  const [hasSearched, setHasSearched] = useState(false);
  const [searching, setSearching] = useState(false);
  const [searchError, setSearchError] = useState('');
  const [selectedId, setSelectedId] = useState('');
  const [searchedAt, setSearchedAt] = useState<number | null>(null);
  const [now, setNow] = useState(Date.now());
  const requestSequence = useRef(0);

  useEffect(() => {
    if (!searchedAt) return;
    setNow(Date.now());
    const timer = window.setInterval(() => setNow(Date.now()), 1000);
    return () => window.clearInterval(timer);
  }, [searchedAt]);

  useEffect(() => () => {
    requestSequence.current++;
  }, []);

  const runSearch = async (event: React.FormEvent) => {
    event.preventDefault();
    const query = hull.trim();
    if (!query || searching) return;
    const sequence = ++requestSequence.current;
    setSearching(true);
    setSearchError('');
    setCandidates([]);
    setSelectedId('');
    setSearchedAt(null);
    setHasSearched(false);
    try {
      const result = await searchShips(projectId, query);
      if (sequence !== requestSequence.current) return;
      const receivedAt = Date.now();
      setCandidates(Array.isArray(result) ? result : []);
      setSearchedAt(receivedAt);
      setNow(receivedAt);
      setHasSearched(true);
    } catch (error) {
      if (sequence !== requestSequence.current) return;
      setSearchError(error instanceof Error && error.message ? error.message : 'Unable to search NBW ships.');
      setHasSearched(true);
    } finally {
      if (sequence === requestSequence.current) setSearching(false);
    }
  };

  const selectedCandidate = useMemo(
    () => candidates.find(candidate => candidate.nbwShipId && candidate.nbwShipId === selectedId) || null,
    [candidates, selectedId]
  );
  const selectedEvaluation = selectedCandidate
    ? evaluateShipCandidate({
        candidate: selectedCandidate,
        candidates,
        ships,
        currentIndex: shipIndex,
        searchedAt,
        now,
      })
    : null;
  const expired = Boolean(searchedAt && now - searchedAt >= SHIP_CANDIDATE_VALIDITY_MS);
  const remainingMinutes = searchedAt
    ? Math.max(0, Math.ceil((SHIP_CANDIDATE_VALIDITY_MS - (now - searchedAt)) / 60000))
    : 0;
  const differences = selectedCandidate ? milestoneDifferences(localShip, selectedCandidate) : [];
  const changedCount = differences.filter(row => row.different).length;

  const confirm = () => {
    if (!selectedCandidate || !selectedEvaluation?.selectable) return;
    const finalEvaluation = evaluateShipCandidate({
      candidate: selectedCandidate,
      candidates,
      ships,
      currentIndex: shipIndex,
      searchedAt,
      now: Date.now(),
    });
    if (!finalEvaluation.selectable) {
      setNow(Date.now());
      return;
    }
    onConfirm(selectedCandidate);
  };

  return (
    <WorkspaceDialog
      wide
      eyebrow="NBW ship schedule"
      title={`Link ship ${localShip.hullNumber || shipIndex + 1}`}
      onClose={onClose}
      cancelLabel="Cancel"
      actions={
        <button
          type="button"
          className="nbButton nbButton--primary"
          disabled={!selectedCandidate || !selectedEvaluation?.selectable}
          onClick={confirm}
        >
          <Link2 size={13} aria-hidden="true" /> Link ship
        </button>
      }
    >
      <div className="paShipLinkDialog">
        <p className="paConfigHelpText">
          Search NBW by hull number, select one exact match, and review all six milestone differences. Linking saves only the NBW ship ID; the local manual dates remain preserved for a later unlink.
        </p>

        <form className="paShipSearchForm" onSubmit={event => void runSearch(event)}>
          <label htmlFor={`ship-link-search-${shipIndex}`} className="nbLabel paConfigLabel">
            Hull number
          </label>
          <div className="paConfigInputRow">
            <input
              id={`ship-link-search-${shipIndex}`}
              type="text"
              value={hull}
              onChange={event => setHull(event.target.value)}
              placeholder="Enter NBW hull number"
              className="paConfigControl"
              autoComplete="off"
            />
            <button
              type="submit"
              className="nbButton nbButton--primary paShipSearchBtn"
              disabled={searching || !hull.trim()}
            >
              <Search size={13} aria-hidden="true" /> {searching ? 'Searching…' : 'Search'}
            </button>
          </div>
          <p className="paShipSearchHint">
            Search results can be linked for 10 minutes. A new search clears the current selection.
          </p>
        </form>

        {searchError && (
          <div role="alert" className="paConfigInlineWarning">
            <AlertTriangle size={14} aria-hidden="true" />
            <span>{searchError}</span>
          </div>
        )}

        {hasSearched && !searching && !searchError && candidates.length === 0 && (
          <div className="paConfigEmptyBox">No NBW ships matched this hull number.</div>
        )}

        {candidates.length > 0 && (
          <section className="paShipCandidateSection" aria-label="NBW search results">
            <header className="paShipCandidateHead">
              <div>
                <span className="nbLabel">Matches</span>
                <strong>{candidates.length} result{candidates.length === 1 ? '' : 's'}</strong>
              </div>
              <span className={expired ? 'paShipExpiry isExpired' : 'paShipExpiry'}>
                {expired ? 'Search expired — search again' : `${remainingMinutes || 1} min remaining`}
              </span>
            </header>

            <div className="paShipCandidateList" role="radiogroup" aria-label="Select an NBW ship">
              {candidates.map((candidate, index) => {
                const evaluation = evaluateShipCandidate({
                  candidate,
                  candidates,
                  ships,
                  currentIndex: shipIndex,
                  searchedAt,
                  now,
                });
                const candidateId = candidate.nbwShipId || `candidate-${index}`;
                const selected = Boolean(candidate.nbwShipId && candidate.nbwShipId === selectedId);
                return (
                  <label
                    key={candidateId}
                    className={`paShipCandidate${selected ? ' isSelected' : ''}${evaluation.selectable ? '' : ' isDisabled'}`}
                  >
                    <input
                      type="radio"
                      name={`ship-candidate-${shipIndex}`}
                      value={candidate.nbwShipId || ''}
                      checked={selected}
                      disabled={!evaluation.selectable}
                      onChange={() => setSelectedId(candidate.nbwShipId || '')}
                    />
                    <span className="paShipCandidateMain">
                      <span className="paShipCandidateTitle">
                        <strong>{candidate.hullNumber || 'Unnamed hull'}</strong>
                        <span className="paShipCandidateId">{candidate.nbwShipId || 'No NBW ID'}</span>
                      </span>
                      <span className="paShipCandidateDates">
                        {SHIP_MILESTONE_FIELDS.slice(0, 3).map(field => (
                          <span key={field}>
                            <small>{SHIP_MILESTONE_LABELS[field]}</small>
                            {formatShipDate(candidate[field], 'iso')}
                          </span>
                        ))}
                        <span>
                          <small>Sea Trial</small>
                          {formatShipDate(candidate.seaTrial, 'iso')}
                        </span>
                        <span>
                          <small>Delivery</small>
                          {formatShipDate(candidate.delivery, 'iso')}
                        </span>
                        <span>
                          <small>Contract</small>
                          {formatShipDate(candidate.contractDelivery, 'iso')}
                        </span>
                      </span>
                      {!evaluation.selectable && (
                        <span className="paShipCandidateBlocked">{evaluation.reasons.join(' ')}</span>
                      )}
                    </span>
                  </label>
                );
              })}
            </div>
          </section>
        )}

        {selectedCandidate && (
          <section className="paShipCompareSection" aria-label="Six milestone comparison">
            <header className="paShipCompareHead">
              <div>
                <span className="nbLabel">Confirm six-date differences</span>
                <strong>{changedCount ? `${changedCount} date${changedCount === 1 ? '' : 's'} differ from local values` : 'All six dates match'}</strong>
              </div>
              <span className="paShipCompareNote">Linked rows show NBW values only; local values return on unlink.</span>
            </header>
            <div className="tableWrap">
              <table className="paShipCompareTable">
                <thead>
                  <tr>
                    <th scope="col">Milestone</th>
                    <th scope="col">Local manual value</th>
                    <th scope="col">Selected NBW value</th>
                    <th scope="col">Status</th>
                  </tr>
                </thead>
                <tbody>
                  {differences.map(row => (
                    <tr key={row.field} className={row.different ? 'isDifferent' : ''}>
                      <th scope="row">{row.label}</th>
                      <td>{formatShipDate(row.local, 'iso')}</td>
                      <td>{formatShipDate(row.remote, 'iso')}</td>
                      <td>{row.different ? 'Different' : 'Same'}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          </section>
        )}
      </div>
    </WorkspaceDialog>
  );
}
