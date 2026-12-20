import { useStore } from '../../store';
import type { CompanyCalendar, ScheduleSnapshot, ShipMilestone } from '../../types';
import { apiClient } from './apiClient';
import { projectResource } from './projectsApi';

export type { ScheduleSnapshot } from '../../types';

export function searchShips(project: string, hull: string) {
  return apiClient.json<ShipMilestone[]>(projectResource(project, 'ship-candidates') + '?' + new URLSearchParams({ hull }), { cache: 'no-store' });
}

export function loadSchedules(project: string) {
  return apiClient.json<ScheduleSnapshot[]>(projectResource(project, 'ship-schedules'), { cache: 'no-store' });
}

// Keep the company snapshot out of project configuration, dirty keys and PATCH requests.
function adopt(calendar: CompanyCalendar, previous?: CompanyCalendar) {
  useStore.setState(state => {
    if (state.session?.mode !== 'kjx' || (previous && previous !== state.data.settings.companyCalendar)) return state;
    const current = state.data.settings.companyCalendar;
    if (current && calendar.syncedAt === current.syncedAt && calendar.stale === current.stale) return state;
    return { data: { ...state.data, settings: { ...state.data.settings, companyCalendar: calendar } } };
  });
}

export async function refreshCompanyCalendar() {
  const project = useStore.getState().activeProjectId;
  if (!project) throw new Error('Select a project');
  const next = await apiClient.json<CompanyCalendar>(projectResource(project, 'work-calendar/refresh'), { method: 'POST', json: {} });
  adopt(next);
  return next;
}

export async function readCompanyCalendar() {
  const previous = useStore.getState().data.settings.companyCalendar;
  if (!previous) return;
  try {
    const { companyCalendar } = await apiClient.json<{ companyCalendar?: CompanyCalendar }>('settings', { cache: 'no-store' });
    if (companyCalendar) adopt(companyCalendar, previous);
  } catch {
    adopt({ ...previous, stale: true }, previous);
  }
}
