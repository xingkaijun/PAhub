import React from 'react';
import { AlertTriangle, Flag, Ship } from 'lucide-react';
import type { ProjectSummaryConfig, ShipMilestone } from '../types';
import { projectDateKey } from '../lib/deadline';
import { ReportPage } from './reportLayout';
import { formatShipDate, formatSyncTime, SHIP_MILESTONE_FIELDS, SHIP_MILESTONE_LABELS,
  type ResolvedShipMilestone, type ShipMilestoneField } from './useShipSchedules';

export const SHIPS_PER_SHEET = 6;
const phases = ['Block assembly', 'In dock', 'Quayside', 'Trials to delivery'];
const day = 86400000;
const month = new Intl.DateTimeFormat('en-GB', { timeZone: 'UTC', month: 'short' });
const period = new Intl.DateTimeFormat('en-GB', { timeZone: 'UTC', month: 'short', year: 'numeric' });

function instant(value?: string) {
  const key = value?.slice(0, 10);
  if (!key || !/^\d{4}-\d{2}-\d{2}$/.test(key)) return null;
  const ms = Date.parse(key);
  return Number.isFinite(ms) && new Date(ms).toISOString().slice(0, 10) === key ? ms : null;
}

// Align all sheets to the same full calendar periods. Absolute day offsets keep
// February, leap years and cross-time-zone viewing proportional to the dates.
function timeScale(rows: ResolvedShipMilestone[]) {
  const dates = rows.flatMap(({ ship }) => SHIP_MILESTONE_FIELDS.map(key => instant(ship[key]))).filter(t => t !== null);
  if (!dates.length) return null;
  const first = Math.min(...dates), last = Math.max(...dates);
  const monthId = (t: number) => new Date(t).getUTCFullYear() * 12 + new Date(t).getUTCMonth();
  const count = monthId(last) - monthId(first) + 1;
  const step = count <= 12 ? 1 : count <= 30 ? 3 : count <= 60 ? 6 : Math.ceil(count / 96) * 12;
  const start = Math.floor(monthId(first) / step) * step;
  const n = Math.floor((monthId(last) - start) / step) + 1;
  const boundary = (i: number) => Date.UTC(Math.floor(start / 12), start % 12 + step * i, 1);
  const low = boundary(0), high = boundary(n);
  const x = (t: number) => 100 * (t - low) / (high - low);
  const ticks = Array.from({ length: n }, (_, i) => {
    const date = new Date(boundary(i));
    const label = step === 1 ? month.format(date) : step < 12 ? `${step === 3 ? 'Q' : 'H'}${date.getUTCMonth() / step + 1}` : String(date.getUTCFullYear());
    return { label, year: date.getUTCFullYear(), left: x(boundary(i)), width: x(boundary(i + 1)) - x(boundary(i)) };
  });
  const today = Date.parse(projectDateKey(Date.now()));
  return { ticks, x, step, today: today >= low && today < high ? x(today) : null,
    range: count === 1 ? period.format(first) : `${period.format(first)} – ${period.format(last)}` };
}

type Scale = NonNullable<ReturnType<typeof timeScale>>;
function segments(ship: ShipMilestone) {
  const stops: ShipMilestoneField[] = ['steelCutting', 'keelLaying', 'launching', 'seaTrial', 'delivery'];
  if (!ship.seaTrial) stops.splice(3, 1);
  return stops.slice(1).flatMap((key, i) => {
    const from = instant(ship[stops[i]]), to = instant(ship[key]);
    if (from === null || to === null || to <= from) return [];
    const range = `${formatShipDate(ship[stops[i]])} to ${formatShipDate(ship[key])}`;
    return [{ from, to, index: i, days: (to - from) / day, range }];
  });
}

function Variance({ ship }: { ship: ShipMilestone }) {
  const delivery = instant(ship.delivery), contract = instant(ship.contractDelivery);
  if (delivery === null || contract === null) return <span className="shipVariance">—</span>;
  const gap = (delivery - contract) / day;
  return <span className={`shipVariance ${gap > 0 ? 'late' : 'onTime'}`}>
    {gap ? `${Math.abs(gap)}d ${gap > 0 ? 'late' : 'early'}` : 'On date'}
  </span>;
}

function Track({ ship, scale, detail }: { ship: ShipMilestone; scale: Scale; detail?: number }) {
  const items = segments(ship).filter(s => detail === undefined || s.index === detail);
  const markers = detail === undefined ? SHIP_MILESTONE_FIELDS : [];
  return <div className="shipTrack">
    {scale.ticks.map(tick => <i key={tick.left} className="shipGridLine" style={{ left: `${tick.left}%` }} />)}
    {scale.today !== null && <i className="shipToday" style={{ left: `${scale.today}%` }} title="Today" />}
    {items.map(s => {
      const width = scale.x(s.to) - scale.x(s.from);
      const description = `${phases[s.index]} · ${s.range} · ${s.days} days`;
      return <span key={s.index} className={`shipSpan phase${s.index}`} style={{ left: `${scale.x(s.from)}%`, width: `${width}%` }}
        title={description} aria-label={description}>{width >= 11 && `${s.days}d`}</span>;
    })}
    {markers.map(key => {
      const t = instant(ship[key]);
      if (t === null) return null;
      const label = `${SHIP_MILESTONE_LABELS[key]} · ${formatShipDate(ship[key])}`;
      return <span key={key} className={`shipPoint ${key}`} title={label} aria-label={label} style={{ left: `${scale.x(t)}%` }}>
        {key === 'contractDelivery' && <Flag size={11} strokeWidth={2} fill="currentColor" />}
      </span>;
    })}
  </div>;
}

function Gantt({ rows, scale, offset }: { rows: ResolvedShipMilestone[]; scale: Scale | null; offset: number }) {
  if (!scale) return <p className="shipEmpty">No construction dates available</p>;
  const single = rows.length === 1 && offset === 0;
  const trial = rows.some(row => row.ship.seaTrial);
  return <section className="shipGantt" aria-label="Project Schedule">
    <div className="shipSectionTitle"><h3>Construction schedule</h3><span>{scale.range}</span></div>
    <div className="shipKey">
      {phases.slice(0, trial ? 4 : 3).map((label, i) => <span key={label}><i className={`phase${i}`} />{label}</span>)}
      <span><i className="shipKeyDelivery" />Delivery</span>
      <span><Flag size={11} fill="currentColor" />Contract</span>
      {scale.today !== null && <span><i className="shipKeyToday" />Today</span>}
    </div>
    <div className="shipAxis shipLane">
      <strong>Hull No.</strong>
      <div className="shipTime">
        {scale.ticks.map(t => <span key={t.left} style={{ left: `${t.left}%`, width: `${t.width}%` }}>
          {scale.step < 12 && <small>{t.year}</small>}{t.label}
        </span>)}
      </div>
      <strong>vs. contract</strong>
    </div>
    {rows.map(({ ship }, i) => <div key={i} className="shipLane shipHullLane">
      <strong title={ship.hullNumber}>{ship.hullNumber || `Ship ${offset + i + 1}`}</strong>
      <Track ship={ship} scale={scale} />
      <Variance ship={ship} />
    </div>)}
    {single && segments(rows[0].ship).map(s => <div className="shipLane shipDetailLane" key={s.index}>
      <span>{phases[s.index]}</span>
      <Track ship={rows[0].ship} scale={scale} detail={s.index} />
      <span>{s.days} days</span>
    </div>)}
  </section>;
}

interface Props {
  projectName: string;
  summary: ProjectSummaryConfig;
  ships: ResolvedShipMilestone[];
  totalPages: number;
  warning: string;
  syncedAt: string | null;
}

export function ShipScheduleReport({ projectName, summary, ships, totalPages, warning, syncedAt }: Props) {
  const scale = timeScale(ships);
  return <>{Array.from({ length: Math.ceil(ships.length / SHIPS_PER_SHEET) }, (_, index) => {
    const offset = index * SHIPS_PER_SHEET;
    const rows = ships.slice(offset, offset + SHIPS_PER_SHEET);
    return <ReportPage key={index} pageNumber={index + 1} totalPages={totalPages} projectName={projectName}>
      <div className="shipSheet">
        <header className="shipSectionTitle"><h2>Project Summary</h2>
          <span><Ship size={14} />{ships.length} {ships.length === 1 ? 'ship' : 'ships'}{ships.length > SHIPS_PER_SHEET && ` · ${offset + 1}–${offset + rows.length}`}</span>
        </header>
        <dl className="shipMeta">
          <div><dt>Project / Hull</dt><dd>{projectName}</dd></div>
          <div><dt>Ship Owner</dt><dd>{summary.shipOwner || '—'}</dd></div>
          <div><dt>Milestones Updated</dt><dd>{summary.milestoneUpdateDate?.replaceAll('-', '/') || '—'}</dd></div>
        </dl>
        {warning && <div className="paScheduleReportWarning" role="status"><AlertTriangle size={13} />{warning}</div>}
        <Gantt rows={rows} scale={scale} offset={offset} />
        <section>
          <div className="shipSectionTitle"><h3>Key milestones</h3>{syncedAt && <span>NB Workbench · {formatSyncTime(syncedAt)}</span>}</div>
          <table className="paReportShipTable">
            <thead><tr><th scope="col">Hull No.</th>{SHIP_MILESTONE_FIELDS.map(key => <th key={key} scope="col">
              {key === 'contractDelivery' ? 'Ctr. Delivery' : SHIP_MILESTONE_LABELS[key]}</th>)}</tr></thead>
            <tbody>{rows.map(({ ship, linked, scheduleAvailable, scheduleStale, scheduleMissing }, i) => <tr key={i}>
              <td title={ship.hullNumber}><strong>{ship.hullNumber || `Ship ${offset + i + 1}`}</strong>
                {linked && <span className={`paReportLinkedMeta${!scheduleAvailable || scheduleStale ? ' isWarning' : ''}`}>
                  {scheduleMissing ? 'NBW · Deleted' : !scheduleAvailable ? 'NBW · Unavailable' : scheduleStale ? 'NBW · Stale' : 'NBW'}
                </span>}
              </td>
              {SHIP_MILESTONE_FIELDS.map(key => <td key={key}>{formatShipDate(ship[key])}</td>)}
            </tr>)}</tbody>
          </table>
        </section>
      </div>
    </ReportPage>;
  })}</>;
}
