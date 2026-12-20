import type { NbwCalendar } from './nbw-calendar.ts';
import type { NbwShips } from './nbw-ships.ts';
import { requestUser } from './identity.ts';
import { errorResponse, type Router } from './router.ts';
import { safeId } from './pcf-model.ts';

const reply = (data: unknown) => Response.json(data, { headers: { 'Cache-Control': 'no-store' } });
const disabled = () => errorResponse('NB Workbench is not configured', 404);

export function registerNbwRoutes(router: Router, calendar?: NbwCalendar, ships?: NbwShips) {
  if (!router.kjx) return;
  router.add({ pattern: /^\/api\/projects\/([^/]+)\/work-calendar\/refresh$/, methods: ['POST'],
    policies: [{ method: 'POST', capability: 'project.settings' }], handle: async ctx => {
      if (!calendar) return disabled();
      const data = await calendar.refresh();
      return router.options.projectAccess?.(ctx.request) || reply(data);
    } });
  router.add({ pattern: /^\/api\/projects\/([^/]+)\/ship-candidates$/, methods: ['GET'],
    policies: [{ method: 'GET', capability: 'project.settings' }], handle: async ctx => {
      if (!ships) return disabled();
      const project = safeId(ctx.params[0]);
      const hull = ctx.url.searchParams.get('hull')?.trim() || '';
      try {
        const result = await ships.search(project, requestUser(ctx.request)!.id, hull);
        return router.options.projectAccess?.(ctx.request) || reply(result);
      } catch (error) {
        if ((error as { status?: number }).status === 400) return errorResponse('Invalid hull number', 400);
        console.warn(`[nbw] ship search failed: ${error instanceof Error ? error.message : String(error)}`);
        return errorResponse('Ship lookup unavailable. Try again later.', 502);
      }
    } });
  router.add({ pattern: /^\/api\/projects\/([^/]+)\/ship-schedules$/, methods: ['GET'],
    policies: [{ method: 'GET', capability: 'view' }], handle: async ctx => {
      if (!ships) return disabled();
      // No client-supplied list of IDs: a viewer only sees this project's saved links.
      const result = await ships.refresh(safeId(ctx.params[0]));
      return router.options.projectAccess?.(ctx.request) || reply(result);
    } });
}
