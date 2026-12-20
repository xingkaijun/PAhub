import React, { useEffect, useMemo, useState } from 'react';
import { AlertTriangle, CalendarClock, RefreshCw } from 'lucide-react';
import { refreshCompanyCalendar } from '../services/api/nbw';
import type { CompanyCalendar } from '../types';
import { riseIndex } from './nbins/motion';
import { formatShipDate, formatSyncTime } from './useShipSchedules';

function entryYear(value: string) {
  const match = /^(\d{4})/.exec(String(value || ''));
  return match ? Number(match[1]) : null;
}

export function companyCalendarYears(calendar: CompanyCalendar) {
  const years = new Set<number>();
  for (const holiday of calendar.holidays || []) {
    const start = entryYear(holiday.startDate);
    const end = entryYear(holiday.endDate);
    if (start) years.add(start);
    if (end && start && end >= start && end - start <= 5) {
      for (let year = start + 1; year <= end; year++) years.add(year);
    } else if (end) {
      years.add(end);
    }
  }
  for (const workingDay of calendar.workingDays || []) {
    const year = entryYear(workingDay.date);
    if (year) years.add(year);
  }
  return [...years].sort((a, b) => a - b);
}

export function missingCompanyCalendarYears(calendar: CompanyCalendar, now = new Date()) {
  const covered = companyCalendarYears(calendar);
  const coveredSet = new Set(covered);
  const missing = new Set<number>();
  const currentYear = now.getFullYear();
  if (!coveredSet.has(currentYear)) missing.add(currentYear);
  if (covered.length > 1) {
    for (let year = covered[0]; year <= covered[covered.length - 1]; year++) {
      if (!coveredSet.has(year)) missing.add(year);
    }
  }
  return [...missing].sort((a, b) => a - b);
}

function preferredCalendarYear(years: number[], now = new Date()) {
  const currentYear = now.getFullYear();
  if (years.includes(currentYear)) return currentYear;
  return years.find(year => year > currentYear) ?? years[years.length - 1] ?? null;
}

function holidayRange(startDate: string, endDate: string) {
  const start = formatShipDate(startDate, 'iso');
  const end = formatShipDate(endDate, 'iso');
  return start === end ? start : `${start} – ${end}`;
}

export const CompanyCalendarCard: React.FC<{ calendar: CompanyCalendar }> = ({ calendar }) => {
  const [refreshing, setRefreshing] = useState(false);
  const [refreshError, setRefreshError] = useState('');
  const years = useMemo(() => companyCalendarYears(calendar), [calendar]);
  const [selectedYear, setSelectedYear] = useState<number | null>(() => preferredCalendarYear(years));
  const missingYears = useMemo(() => missingCompanyCalendarYears(calendar), [calendar]);
  const missingWarning = missingYears.length > 0
    ? `Missing calendar year${missingYears.length > 1 ? 's' : ''}: ${missingYears.join(', ')}. Verify deadlines that cross the missing period.`
    : '';
  const calendarWarning = refreshError
    ? refreshError
    : calendar.stale
      ? `The company calendar could not refresh upstream. Showing cached revision ${calendar.revision === null ? 'unknown' : calendar.revision}.`
      : missingWarning;

  useEffect(() => {
    setSelectedYear(previous => (
      previous !== null && years.includes(previous) ? previous : preferredCalendarYear(years)
    ));
  }, [years]);

  const handleRefresh = async () => {
    if (refreshing) return;
    setRefreshing(true);
    setRefreshError('');
    try {
      await refreshCompanyCalendar();
    } catch (error) {
      setRefreshError(
        error instanceof Error && error.message
          ? error.message
          : 'Unable to refresh the company calendar. The cached calendar remains active.'
      );
    } finally {
      setRefreshing(false);
    }
  };

  return (
    <section className="nbCard paConfigCard nbRise" style={riseIndex(4)}>
      <div className="paConfigCardHead">
        <div className="paConfigCardTitleGroup">
          <span className="paConfigCardIcon paConfigCardIcon--danger" aria-hidden="true">
            <CalendarClock size={15} />
          </span>
          <h2 className="paConfigCardHeading">Company Work Calendar</h2>
        </div>
        <span className={`paConfigCalendarStatus${calendar.stale ? ' isStale' : ''}`}>
          {calendar.stale ? 'Stale snapshot' : 'Read-only · Current'}
        </span>
      </div>

      <div className="paConfigCardBody">
        <div className="paConfigCalendarMeta" aria-label="Company calendar status">
          <span>
            <strong>Source</strong> NB Workbench
          </span>
          <span>
            <strong>Revision</strong> {calendar.revision === null ? 'Not available' : calendar.revision}
          </span>
          <span>
            <strong>Synced</strong> {formatSyncTime(calendar.syncedAt)}
          </span>
        </div>

        <div className="paConfigCalendarActions">
          <label className="paConfigCalendarYearPicker">
            <span className="nbLabel paConfigLabel">Calendar year</span>
            <select
              aria-label="Company calendar year"
              value={selectedYear ?? ''}
              onChange={event => setSelectedYear(Number(event.target.value) || null)}
              disabled={years.length === 0}
              className="paConfigControl"
            >
              {years.length === 0 ? (
                <option value="">No years</option>
              ) : (
                years.map(year => <option key={year} value={year}>{year}</option>)
              )}
            </select>
          </label>
          <button
            type="button"
            onClick={() => void handleRefresh()}
            disabled={refreshing}
            className="nbButton"
          >
            <RefreshCw size={13} className={refreshing ? 'paSpin' : ''} aria-hidden="true" />
            {refreshing ? 'Refreshing…' : 'Refresh calendar'}
          </button>
        </div>
        <p className="paConfigHelpText">
          Company holidays, adjusted working days, and make-up workdays are managed in NB Workbench and cannot be edited here.
        </p>

        {calendarWarning && (
          <div role={refreshError ? 'alert' : 'status'} className="paConfigInlineWarning">
            <AlertTriangle size={14} aria-hidden="true" />
            <span>
              {calendarWarning}
              {calendarWarning !== missingWarning && missingWarning ? ` ${missingWarning}` : ''}
            </span>
          </div>
        )}

        <div className="paConfigCalendarYears">
          {selectedYear !== null ? (() => {
            const year = selectedYear;
            const holidays = (calendar.holidays || []).filter(item => {
              const start = entryYear(item.startDate);
              const end = entryYear(item.endDate);
              return start === year || end === year || (start && end && year >= start && year <= end);
            });
            const workingDays = (calendar.workingDays || []).filter(item => entryYear(item.date) === year);
            return (
              <section key={year} className="paConfigCalendarYear">
                <header>
                  <h3>{year}</h3>
                  <span>
                    {(holidays.length ? `${holidays.length} holiday${holidays.length === 1 ? '' : 's'}` : '') +
                      (holidays.length && workingDays.length ? ' · ' : '') +
                      (workingDays.length ? `${workingDays.length} make-up day${workingDays.length === 1 ? '' : 's'}` : '') ||
                      'No entries'}
                  </span>
                </header>
                <div className="paConfigCalendarEntryList">
                  {holidays.map(item => (
                    <div key={`holiday-${item.id}`} className="paConfigCalendarEntry">
                      <span className="paConfigCalendarEntryType">Holiday</span>
                      <span className="paConfigCalendarEntryName">{item.name || 'Company holiday'}</span>
                      <span className="paConfigCalendarEntryDate">{holidayRange(item.startDate, item.endDate)}</span>
                    </div>
                  ))}
                  {workingDays.map(item => (
                    <div key={`work-${item.id}`} className="paConfigCalendarEntry isWorkday">
                      <span className="paConfigCalendarEntryType">Make-up</span>
                      <span className="paConfigCalendarEntryName">{item.name || 'Working day'}</span>
                      <span className="paConfigCalendarEntryDate">{formatShipDate(item.date, 'iso')}</span>
                    </div>
                  ))}
                </div>
              </section>
            );
          })() : <div className="paConfigEmptyBox">No company calendar entries</div>}
        </div>
      </div>
    </section>
  );
};
