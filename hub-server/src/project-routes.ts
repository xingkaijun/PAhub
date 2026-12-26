import type { Router } from './router.ts';
import { errorResponse } from './router.ts';
import { safeId } from './pcf-model.ts';
import { getProjectDetail, getProjectDrawings, getProjectList, MAX_DRAWING_IDS } from './project-read.ts';
import { conditionalJson } from './etag.ts';
import type { ProjectWriter } from './project-write.ts';
import { requestUser } from './identity.ts';
import { registerBulkStatusRoutes } from './bulk-status.ts';
import { registerSendAllRoutes, legacySendAllOverLimit } from './send-all.ts';
import { MAX_SEND_ALL_DRAWINGS } from '../../lib/send-all.ts';
import {canAccessProject,projectRoster,projectAssigneeNames} from './project-membership.ts';

export function registerProjectRoutes(router: Router, writer: ProjectWriter) {
  registerBulkStatusRoutes(router, writer);
  registerSendAllRoutes(router, writer);
  router.add({pattern:/^\/api\/projects\/([^/]+)\/unlock$/,methods:['POST'],policies:[{method:'POST',capability:'view'}],handle:ctx => router.options.projectSession ? router.options.projectSession.unlock(ctx.request,safeId(ctx.params[0])) : errorResponse('Project sessions unavailable',503)});
  router.add({pattern:/^\/api\/projects$/,methods:['GET'],policies:[{method:'GET',capability:'view'}],handle:ctx => Response.json(getProjectList(writer.storage.db).filter(project=>!router.kjx || canAccessProject(writer.storage.db,String(project.id),requestUser(ctx.request))).map(project=>router.kjx ? {...project,passwordProtected:false} : project))});
  // POST reads the project; PATCH saves field deltas with revision checks. The old whole-project PUT had no
  // caller left in the app and could overwrite concurrent edits; whole-project replacement is import-only
  // (importer.ts and the admin JSON import call ProjectWriter.save directly). Project-level writes require
  // an administrator; reviewers only read.
  router.add({pattern:/^\/api\/projects\/([^/]+)$/,methods:['POST','PATCH'],policies:[{method:'POST',capability:'view'},{method:'PATCH',capability:'drawing.update'}],handle:async ctx => {
    const p = safeId(ctx.params[0]), body = await ctx.json();
    const access=router.kjx ? router.options.projectAccess?.(ctx.request) : undefined;if(access)return access;
    if (ctx.request.method === 'POST') {
      const project = getProjectDetail(writer.storage.db,p);
      if (!project) return errorResponse('Project not found: ' + p,404);
      // ETag + 304: a refresh that finds nothing new costs a header instead of the whole project.
      if (router.kjx) { (project as any).passwordProtected=false;(project as any).assigneeNames=projectAssigneeNames(writer.storage.db,p); Object.assign(project.conf,{reviewers:projectRoster(writer.storage.db,p),passwordSet:false}); }
      return conditionalJson(ctx.request,project);
    }
    if (!router.kjx && router.options.adminSession && !router.options.adminSession.isAdmin(ctx.request)) return errorResponse('Administrator permission required',403);
    // Old pages still run Send All as one project PATCH of statuses plus cleared checks. That exact
    // shape above the Send All limit is rejected whole before any write; other PATCH saves are unchanged.
    if (legacySendAllOverLimit(body)) return errorResponse('Send All supports at most ' + MAX_SEND_ALL_DRAWINGS + ' drawings per batch. Refresh to the latest app and send smaller batches.', 400);
    return Response.json(await writer.patch(p,body,router.kjx ? requestUser(ctx.request) : undefined));
  }});
  // Only the named drawings (ids=a,b or repeated ids=), with their review-tracker rows, for drawing-changed events.
  // The shared router project guard covers both reads, all child routes and PCF routes.
  router.add({pattern:/^\/api\/projects\/([^/]+)\/drawings$/,methods:['GET'],policies:[{method:'GET',capability:'view'}],handle:ctx => {
    const p = safeId(ctx.params[0]);
    const ids = ctx.url.searchParams.getAll('ids').flatMap(value => value.split(',')).map(id => id.trim()).filter(Boolean);
    if (!ids.length) return errorResponse('ids is required',400);
    if (new Set(ids).size > MAX_DRAWING_IDS) return errorResponse('Too many ids (max ' + MAX_DRAWING_IDS + ')',400);
    const db = writer.storage.db;
    const result = getProjectDrawings(db,p,ids);
    if (!result) return errorResponse('Project not found: ' + p,404);
    return conditionalJson(ctx.request,router.kjx ? {...result,assigneeNames:projectAssigneeNames(db,p)} : result);
  }});
}
