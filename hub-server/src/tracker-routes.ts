import type { Router } from './router.ts';
import { errorResponse } from './router.ts';
import { fail, safeId } from './pcf-model.ts';
import { getReviewTracker } from './project-read.ts';
import { requestUser } from './identity.ts';
import { authorizeTracker, auditTracker } from './tracker-auth.ts';
import { conditionalJson } from './etag.ts';
import { coordinatedTransaction } from './commit-hooks.ts';
import { writeTracker, verifyProjectWrite, type ProjectWriter } from './project-write.ts';
import { assertTrackerRounds } from './round-signoffs.ts';

// Legacy PUTs send the tracker map itself. Round-scoped writes wrap it, so older clients and tests keep working.
// A body carrying expectedRounds is always treated as the round-scoped form; malformed fields are a 400, never a legacy write.
function splitTrackerWrite(body: Record<string, any>): { data: Record<string, any>; expectedRounds?: Record<string, unknown> } {
  if (!Object.hasOwn(body, 'expectedRounds')) return { data: body };
  if (Object.keys(body).some(key => key !== 'tracker' && key !== 'expectedRounds')) fail('Invalid tracker write');
  const data = body.tracker, expectedRounds = body.expectedRounds;
  if (!data || typeof data !== 'object' || Array.isArray(data)) fail('Invalid tracker write');
  if (!expectedRounds || typeof expectedRounds !== 'object' || Array.isArray(expectedRounds) || Object.values(expectedRounds).some(value => typeof value !== 'string' && typeof value !== 'number'))
    fail('Invalid expected review rounds');
  return { data, expectedRounds };
}

export function registerTrackerRoutes(router: Router, writer: ProjectWriter) {
  // Reading the tracker is open to reviewers; changing or sending it is administrative.
  router.add({pattern:/^\/api\/projects\/([^/]+)\/review-tracker$/,methods:['GET','PUT'],policies:[{method:'GET',capability:'view'},{method:'PUT',capability:'tracker.edit'}],handle:async ctx => {
    const p = safeId(ctx.params[0]);
    if (ctx.request.method === 'GET') return conditionalJson(ctx.request,getReviewTracker(writer.storage.db,p));
    if (!router.kjx && router.options.adminSession && !router.options.adminSession.isAdmin(ctx.request)) return errorResponse('Administrator permission required',403);
    const { data, expectedRounds } = splitTrackerWrite(await ctx.json());
    // The authorization check, round check and write share the drawing lock and one coordinated transaction,
    // so unauthorized callers cannot probe rounds and realtime events fire only after commit.
    return writer.storage.serialMany(p, Object.keys(data), () => coordinatedTransaction(writer.storage.db,'tracker_write',hooks=>{
      if (router.kjx) {
        const user = requestUser(ctx.request)!;
        authorizeTracker(writer.storage.db, p, data, user);
        if (expectedRounds) assertTrackerRounds(writer.storage.db, p, data, expectedRounds);
        writeTracker(writer.storage.db, p, data, false, writer.realtime, hooks);
        auditTracker(writer.storage.db, p, data, user);
      } else {
        if (expectedRounds) assertTrackerRounds(writer.storage.db, p, data, expectedRounds);
        writeTracker(writer.storage.db, p, data, false, writer.realtime, hooks);
      }
      return Response.json({success:true,verification:verifyProjectWrite(writer.storage.db,p,[],data)});
    }));
  }});
}
