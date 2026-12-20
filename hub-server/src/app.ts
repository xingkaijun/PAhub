import {AdminApi} from './admin-api.ts';
import {readConfig} from './config.ts';
import {openDatabase} from './database.ts';
import {PcfStorage} from './pcf-storage.ts';
import {PcfApi} from './pcf-api.ts';
import {Router} from './router.ts';
import {registerPcfRoutes} from './pcf-routes.ts';
import {registerProjectRoutes} from './project-routes.ts';
import {ProjectWriter} from './project-write.ts';
import {registerTrackerRoutes} from './tracker-routes.ts';
import {registerActivityRoutes} from './activity-routes.ts';
import {registerSystemRoutes} from './system-routes.ts';
import {listenHub} from './listener.ts';
import type {Middleware} from './http.ts';
import {migratePcfJsonAtStartup} from './pcf-json-migration.ts';
import {createAdminSession,registerAdminSessionRoutes} from './admin-session.ts';
import {migrateProjectPasswords} from './project-password.ts';
import {createProjectSession} from './project-session.ts';
import {createIdentity,createProductionVerifier,requestUser} from './identity.ts';
import type {KjxVerifier} from './kjx-auth-client.ts';
import {ADMIN_POLICIES} from './capabilities.ts';
import {KjxDirectory, type DirectoryOptions} from './kjx-directory.ts';
import {createNbwClient, type NbwClient} from './nbw-client.ts';
import {NbwCalendar} from './nbw-calendar.ts';
import {NbwShips} from './nbw-ships.ts';
import {registerNbwRoutes} from './nbw-routes.ts';
import {initializeSaveReceipts} from './project-save-receipts.ts';
import {registerReviewerRoutes} from './reviewer-routes.ts';
import {registerTeamDirectoryRoutes} from './team-directory-routes.ts';
import {canAccessProject,initializeMembershipSchema,projectRequestDenied} from './project-membership.ts';

export async function createHub(options: {middleware?: Middleware;host?: '127.0.0.1';verifier?: KjxVerifier;directory?: DirectoryOptions;nbw?: NbwClient;nbwShips?: ConstructorParameters<typeof NbwShips>[2]} = {}) {
 const config=readConfig();
 const nbw=config.identity.mode==='kjx' ? options.nbw ?? createNbwClient(process.env) : undefined;
 // No listener or live SQLite connection exists while migration/backup runs.
 migratePcfJsonAtStartup(config.dataDir,config.dbPath);
 const db=openDatabase(config.dbPath);
 try { migrateProjectPasswords(db,config.dataDir); } catch (error) { db.close(); throw error; }
 if(config.identity.mode==='kjx'){initializeMembershipSchema(db);initializeSaveReceipts(db);}
 const legacyAdmin=createAdminSession({password:config.env.ADMIN_PASSWORD,apiToken:config.env.API_TOKEN});
 const adminSession=config.identity.mode==='kjx' ? {...legacyAdmin,isAdmin:(request:Request)=>requestUser(request)?.role==='admin'} : legacyAdmin;
 const legacyProjectSession=createProjectSession(db,adminSession);
 const projectSession=config.identity.mode==='kjx' ? {...legacyProjectSession,allowed:(request:Request,project:string)=>canAccessProject(db,project,requestUser(request)),challenge:()=>undefined,unlock:async()=>Response.json({unlocked:true})} : legacyProjectSession;
 const directory=config.identity.mode==='kjx' ? new KjxDirectory({internalUrl:process.env.KJX_INTERNAL_URL,clientId:process.env.KJX_CLIENT_ID,clientSecret:process.env.KJX_CLIENT_SECRET,...options.directory}) : undefined;
 const calendar=nbw ? new NbwCalendar(db,()=>nbw.calendar()) : undefined;
 const ships=nbw ? new NbwShips(db,nbw,options.nbwShips) : undefined;
 const pcf=new PcfApi(new PcfStorage(db,config.dataDir,Date.now,calendar),config.env.API_TOKEN,adminSession,projectSession,{mode:config.identity.mode,grantSecret:config.grantSecret,directory});
 const authenticate=config.identity.mode==='kjx' ? createIdentity(options.verifier || createProductionVerifier(config.identity),db) : undefined;
 const router=new Router({...config.env,adminSession,projectSession,identity:config.identity,authenticate,projectAccess:config.identity.mode==='kjx' ? (request:Request)=>projectRequestDenied(db,request,requestUser(request)) : undefined}),writer=new ProjectWriter(pcf.storage,pcf.realtime,ships);
 registerAdminSessionRoutes(router,adminSession);
 registerPcfRoutes(router,pcf,config.env.ADMIN_PASSWORD);
 registerProjectRoutes(router,writer);
 registerReviewerRoutes(router,writer);
 registerTrackerRoutes(router,writer);
 registerActivityRoutes(router,db);
 if(directory) registerTeamDirectoryRoutes(router,directory,db);
 registerSystemRoutes(router,db,calendar);
 registerNbwRoutes(router,calendar,ships);
 const admin=new AdminApi(db,config.dbPath,legacyAdmin,writer,config.identity.publicUrl);
 router.add({pattern:/^\/api\/admin(?:\/|$)/,auth:'none',policies:ADMIN_POLICIES,handle:ctx=>admin.handle(ctx.request)});
 try {
  // Serve the persisted snapshot at once; a slow or offline NB Workbench must not delay startup.
  let refreshing: Promise<unknown> | undefined=calendar?.refresh();
  const hub=await listenHub(router,config,pcf.realtime,options);
  const timer=calendar ? setInterval(()=>{refreshing=calendar.refresh();},300000).unref() : undefined;
  return {...hub,db,writer,router,pcf,close:async()=>{clearInterval(timer);await hub.close();await refreshing;db.close();}};
 }catch(error){pcf.realtime.close();db.close();throw error;}
}
