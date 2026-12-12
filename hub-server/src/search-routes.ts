import type { Router } from './router.ts';
import { errorResponse } from './router.ts';
import { safeId } from './pcf-model.ts';
import type { ProjectComments } from './comments-register.ts';
import { requestUser, KJX_ENFORCE_PROJECT_PASSWORD } from './identity.ts';
import { canAccessProject, membershipDenied } from './project-membership.ts';
import { SEARCH_MAX_LENGTH, SEARCH_MAX_TERMS, SEARCH_MIN_LENGTH, type CommentSearchProject, type CommentSearchResponse } from '../../types/search.ts';

const CURRENT_LIMIT = 30, OTHER_LIMIT = 10;

/** Parses `q` into distinct search terms, or returns a client error message. */
export function parseSearchTerms(raw: string | null): { query: string; terms: string[] } | string {
  const query = (raw || '').replace(/\s+/g, ' ').trim();
  if (Array.from(query).length < SEARCH_MIN_LENGTH) return 'Enter at least ' + SEARCH_MIN_LENGTH + ' characters';
  if (Array.from(query).length > SEARCH_MAX_LENGTH) return 'Search text is limited to ' + SEARCH_MAX_LENGTH + ' characters';
  const terms = [...new Set(query.toLocaleLowerCase().split(' '))];
  if (terms.length > SEARCH_MAX_TERMS) return 'Use at most ' + SEARCH_MAX_TERMS + ' search words';
  return { query, terms };
}

// Global technical-comment search. KJX only: membership is the access boundary, so the
// cross-project scope is exactly the projects GET /api/projects lists for this user.
export function registerSearchRoutes(router: Router, comments: ProjectComments) {
  router.add({ pattern: /^\/api\/search\/comments$/, methods: ['GET'], policies: [{ method: 'GET', capability: 'view' }], handle: async ctx => {
    if (!router.kjx) return errorResponse('Global search requires KJX sign-in', 404);
    const db = comments.storage.db, user = requestUser(ctx.request), params = ctx.url.searchParams;
    const parsed = parseSearchTerms(params.get('q'));
    if (typeof parsed === 'string') return errorResponse(parsed, 400);
    const scope = params.get('scope') || 'current';
    if (scope !== 'current' && scope !== 'all') return errorResponse('Invalid search scope', 400);
    const rawProject = params.get('project');
    if (!rawProject) return errorResponse('Missing project', 400);
    const current = safeId(rawProject);
    const sessionAllowed = (id: string) => !KJX_ENFORCE_PROJECT_PASSWORD || !router.options.projectSession || router.options.projectSession.allowed(ctx.request, id);
    const all = db.prepare('SELECT id,name FROM projects ORDER BY name COLLATE NOCASE ASC, id ASC').all().map(row => ({ id: String(row.id), name: String(row.name ?? row.id) }));
    const currentProject = all.find(project => project.id === current);
    // Same answer for unknown and forbidden projects: never reveal which IDs exist.
    if (!currentProject || !canAccessProject(db, current, user) || !sessionAllowed(current)) return membershipDenied();
    const targets = [currentProject, ...(scope === 'all' ? all.filter(project => project.id !== current && canAccessProject(db, project.id, user) && sessionAllowed(project.id)) : [])];
    const projects: CommentSearchProject[] = [], failedProjects: CommentSearchResponse['failedProjects'] = [];
    // Sequential on purpose: a cold project parses every PCF, so bound CPU and memory per request.
    for (const project of targets) {
      if (ctx.request.signal.aborted) break;
      const isCurrent = project.id === current;
      try {
        const found = await comments.search(project.id, parsed.terms, isCurrent ? CURRENT_LIMIT : OTHER_LIMIT);
        if (found.total) projects.push({ projectId: project.id, projectName: project.name, current: isCurrent, total: found.total, results: found.results });
      } catch (error) {
        console.error('Global comment search failed for a project:', (error as Error)?.message);
        failedProjects.push({ projectId: project.id, projectName: project.name });
      }
    }
    const body: CommentSearchResponse = { query: parsed.query, terms: parsed.terms, scope, searchedProjects: targets.length, projects, failedProjects, generatedAt: new Date().toISOString() };
    return Response.json(body, { headers: { 'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff' } });
  } });
}
