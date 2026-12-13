import React,{useEffect,useState,useSyncExternalStore} from 'react';
import {useStore} from '../store';
import {storageWarningSnapshot,subscribeStorageWarning} from '../lib/local-storage';
export function SaveStatusBar(){
 const storageWarning=useSyncExternalStore(subscribeStorageWarning,storageWarningSnapshot,()=>null);
 const next=useStore(state=>state.nextAutosaveAt);
 const id=useStore(state=>state.activeProjectId);
 const status=useStore(state=>id?state.saveStatuses[id]:undefined);
 const pending=useStore(state=>state.getUnsavedChangesCount());
 const recoveryPending=useStore(state=>Boolean(id && (state.pendingSaves[id] || state.data.projects.find(project=>project.id===id)?.localOnly)));
 const save=useStore(state=>state.saveProject),refreshSession=useStore(state=>state.refreshSession);
 const [now,setNow]=useState(Date.now());
 useEffect(()=>{if(!status?.retryAt)return;const timer=setInterval(()=>setNow(Date.now()),1000);return()=>clearInterval(timer);},[status?.retryAt]);
 useEffect(()=>{if(!id || !status?.retryAt)return;const timer=setTimeout(()=>{void save(id);},Math.max(0,status.retryAt-Date.now()));return()=>clearTimeout(timer);},[id,status?.retryAt,save]);
 if(!id && !storageWarning)return null;
 const saving=status?.phase==='saving',failed=(pending>0||recoveryPending)&&(status?.phase==='failed'||status?.phase==='unconfirmed');
 const time=status?.lastSuccess?new Date(status.lastSuccess).toLocaleTimeString():null;
 const message=saving?'Saving…':failed?(status?.phase==='unconfirmed'?'Awaiting confirmation: ':'Save failed: ')+status?.reason:pending?'Pending sync: '+pending+' items':time?'Saved · '+time:'No pending changes';
 return <aside role="status" data-testid="save-status-bar" className={'inline-flex max-w-full flex-wrap items-center gap-x-1.5 gap-y-0.5 rounded-full border px-2.5 py-0.5 text-[10px] font-bold normal-case tracking-normal '+(failed||storageWarning?'border-rose-300 bg-rose-50 text-rose-800':'border-teal-200/80 bg-teal-50/90 text-teal-800')}>
  <span className={'h-1.5 w-1.5 shrink-0 rounded-full '+(failed||storageWarning?'bg-rose-500':saving?'bg-amber-500 animate-pulse':'bg-teal-500')} aria-hidden="true" />
  {storageWarning&&<strong className="text-rose-800 mr-1.5">{storageWarning}</strong>}<span>{message}</span>{!!next&&<span> · Next autosave: {new Date(next).toLocaleTimeString()} (15 min)</span>}{failed&&status.retryAt&&<span> · Retry in {Math.max(0,Math.ceil((status.retryAt-now)/1000))}s ({new Date(status.retryAt).toLocaleTimeString()})</span>}
  {failed&&status.failure==='login'?<button className="ml-1.5 underline cursor-pointer" onClick={()=>void refreshSession()}>Sign in / check session</button>:(!saving&&(failed||pending>0))&&<button className="ml-1.5 underline cursor-pointer disabled:cursor-not-allowed disabled:opacity-50" disabled={status?.failure==='forbidden'||status?.failure==='oversize'} onClick={()=>void save(id!,{manual:true})}>Retry now</button>}
 </aside>;
}
