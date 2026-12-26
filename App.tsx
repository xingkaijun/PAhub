import { observeNavCompact } from './lib/nav-compact';
import { apiClient } from './services/api/apiClient';
import { pcfApi } from './services/api/pcfApi';
import { isProjectNotFound, projectsApi } from './services/api/projectsApi';
import { debounceEditSave, startAutosave } from './lib/auto-save';


import React, { Suspense, lazy, useMemo, useState, useEffect, useLayoutEffect, useRef } from 'react';
import { useStore } from './store';
import { DrawingList } from './components/DrawingList';

import { ErrorBoundary } from './components/ErrorBoundary';
import { UnsavedChangesIndicator } from './components/UnsavedChangesIndicator';
import { SaveStatusBar } from './components/SaveStatusBar';
import { AdminLoginDialog } from './components/AdminLoginDialog';
import { IdentityMenu, AuthNotice } from './components/IdentityMenu';
import { GlobalSearch } from './components/GlobalSearch';
import {
  FileStack,
  Settings as SettingsIcon,
  ChevronDown,
  Layers,
  Code,
  Cloud,
  TrendingUp,
  BookOpen,
  Lock,
  Unlock,
  Calendar,
  ClipboardCheck,
  MessageSquare
} from 'lucide-react';
import { ProjectLobby, type RequestProjectPassword } from './components/lobby/ProjectLobby';
import { toLobbyCards } from './components/lobby/lobbyModel';
import { SaveConflictNotice } from './components/SaveConflictNotice';
import { isOwnChange } from './lib/own-saves';
import { readCompanyCalendar } from './services/api/nbw';
import { calculateDeadlineDetails, deadlineCalendarWarning } from './lib/deadline';
import type { CompanyCalendar } from './types';

function CalendarNotice({ calendar, days, holidays }: { calendar: CompanyCalendar; days: number; holidays: string[] }) {
  // Same calculation the server uses: uncovered years fall back to this project's holidays.
  const info = calculateDeadlineDetails(new Date(), days, holidays, undefined, calendar);
  const gap = deadlineCalendarWarning(info);
  if (!calendar.stale && !gap) return null;
  return <div role="status" className="paNoticeBar paNoticeBar--warn">
    <span>{calendar.stale && !info.calendarUnavailable && (calendar.syncedAt ? 'Company calendar offline. Using the last successful sync. ' : 'Company calendar unavailable. ')}
      {gap}</span>
  </div>;
}

const Settings = lazy(() => import('./components/Settings').then(module => ({ default: module.Settings })));
const DailyLogReport = lazy(() => import('./components/DailyLogReport').then(module => ({ default: module.DailyLogReport })));
const ActivityReport = lazy(() => import('./components/ActivityReport').then(module => ({ default: module.ActivityReport })));
const ReviewTracker = lazy(() => import('./components/ReviewTracker').then(module => ({ default: module.ReviewTracker })));
const Manual = lazy(() => import('./components/Manual').then(module => ({ default: module.Manual })));
const Comments = lazy(() => import('./components/Comments').then(module => ({ default: module.Comments })));

const LazyTabFallback: React.FC = () => (
  <div className="flex-1 flex items-center justify-center bg-white/60">
    <div className="text-center">
      <div className="mx-auto mb-3 h-10 w-10 rounded-full border-2 border-teal-200 border-t-teal-600 animate-spin" />
      <p className="text-[10px] font-black uppercase tracking-[0.22em] text-slate-400">Loading Module</p>
    </div>
  </div>
);

const App: React.FC = () => {
  const [activeTab, setActiveTab] = useState<'drawings' | 'activity' | 'dailylog' | 'settings' | 'manual' | 'tracker' | 'comments'>('drawings');
  const data = useStore(state => state.data);
  const activeProjectId = useStore(state => state.activeProjectId);
  const setActiveProject = useStore(state => state.setActiveProject);
  const addProject = useStore(state => state.addProject);
  const isLoading = useStore(state => state.isLoading);
  const fetchProjectList = useStore(state => state.fetchProjectList);
  const loadProject = useStore(state => state.loadProject);
  const saveProject = useStore(state => state.saveProject);
  const fetchGlobalSettings = useStore(state => state.fetchGlobalSettings);
  const isEditMode = useStore(state => state.isEditMode);
  const session = useStore(state => state.session);
  const canConfigure = useStore(state => state.session?.mode==='kjx' ? state.can('project.settings') : state.can('settings.write'));
  const refreshSession = useStore(state => state.refreshSession);
  const logoutAdmin = useStore(state => state.logoutAdmin);
  const hasUnsavedChanges = useStore(state => state.hasUnsavedChanges());
  const getUnsavedChangesCount = useStore(state => state.getUnsavedChangesCount());
  const saveConflict = useStore(state => state.saveConflict);
  const clearSaveConflict = useStore(state => state.clearSaveConflict);
  const projectNotice = useStore(state => state.projectNotice);
  const clearProjectNotice = useStore(state => state.clearProjectNotice);
  const currentProject = useMemo(
    () => data.projects.find(p => p.id === activeProjectId),
    [data.projects, activeProjectId]
  );

  const [showProjectSelector, setShowProjectSelector] = useState(true);
  // Track which project has passed server authorization in this page session before opening realtime streams.
  const [unlockedProjectId, setUnlockedProjectId] = useState<string | null>(null);
  // Project Access Hall: stays mounted while its opening motion plays over the workspace.
  const [lobbyLaunching, setLobbyLaunching] = useState(false);
  const [resumeProjectId, setResumeProjectId] = useState<string>();
  const [startupReady, setStartupReady] = useState(false);
  // Set when the hall is opened over a project that is already open, so the hall can offer the way back.
  const [hallReturnName, setHallReturnName] = useState<string | null>(null);
  const lobbyCards = useMemo(
    () => toLobbyCards((session?.mode==='kjx' && !startupReady ? [] : data.projects).map(p => ({
      id: p.id,
      name: p.name,
      // Loaded drawings are freshest; otherwise use the server's counts from the project list.
      drawingCount: p.drawings?.length ? p.drawings.length : p.listSummary?.drawingCount || 0,
      approvedCount: p.drawings?.length ? p.drawings.filter(d => d.status === 'Approved').length : p.listSummary?.approvedCount || 0,
      lastUpdated: p.lastUpdated,
      locked: session?.mode !== 'kjx' && !!(p.passwordProtected || p.conf?.passwordSet),
    }))),
    [data.projects,session?.mode,startupReady]
  );
  const lobbyVisible = showProjectSelector || lobbyLaunching;
  const [remoteUpdateCount, setRemoteUpdateCount] = useState(0);
  const [showAdminLogin, setShowAdminLogin] = useState(false);
  const sharedCalendar = session?.mode === 'kjx' && data.settings.companyCalendar;
  const calendarEnabled = !!sharedCalendar;
  useEffect(() => {
    if (!calendarEnabled) return;
    const check = () => { if (!document.hidden) void readCompanyCalendar(); };
    const timer = setInterval(check, 60000);
    document.addEventListener('visibilitychange', check);
    return () => { clearInterval(timer); document.removeEventListener('visibilitychange', check); };
  }, [calendarEnabled]);
  useEffect(() => {
    if (!canConfigure && activeTab === 'settings') setActiveTab('drawings');
  }, [canConfigure, activeTab]);

  const navSlotRef = useRef<HTMLDivElement>(null);
  const navRef = useRef<HTMLElement>(null);
  const [compactNav, setCompactNav] = useState(false);
  useLayoutEffect(() => {
    if (navSlotRef.current && navRef.current) {
      return observeNavCompact(navSlotRef.current, navRef.current, setCompactNav);
    }
  }, [canConfigure, session?.mode, isEditMode]);

  // 1. Startup Logic: Server First - FETCH LIST ONLY
  useEffect(() => {
    const initApp = async () => {
      // If we have an active project persisted, we might want to clear it or let user re-select?
      // Requirement: "Before loading project do not enter main page". So we force selection.
      // We don't wipe store, but we require selection.

      useStore.setState({ isLoading: true });
      try {
        // The server, not a build-time password, decides who is an administrator.
        await refreshSession();
        // Try to fetch Server List
        await fetchGlobalSettings();
        await fetchProjectList();
        const state = useStore.getState();
        const query = new URLSearchParams(window.location.search);
        const requested = query.get('project') || query.get('projectId');
        const last = state.data.projects.find(p => p.id === (requested || state.activeProjectId));
        // A protected deep link / last project must never reveal its persisted payload before server authorization.
        if (last && (requested || last.passwordProtected || last.conf?.passwordSet)) setResumeProjectId(last.id);
        setStartupReady(true);
        console.log("Server list fetched. Ready for selection.");
      } catch (err) {
        console.error("Server connection failed", err);
        // Do not auto-offline. Let user choose in Selector (which will show emptiness + Offline button)
      } finally {
        useStore.setState({ isLoading: false });
      }
    };

    initApp();
  }, []);

  const confirmProjectSwitch = async (nextId?: string) => {
    const state = useStore.getState();
    const currentId = state.activeProjectId;
    if (state.bulkBusy) { alert('Wait for the bulk change to finish before switching workspaces.'); return false; }
    if (!currentId || currentId === nextId || !state.hasUnsavedChanges()) return true;
    if (state.session?.mode !== 'kjx') {
      const saveFirst = window.confirm('You have unsaved changes in the current project.\n\nOK: save before switching. Cancel: choose whether to discard changes.');
      if (!saveFirst) return window.confirm('Discard unsaved changes and leave this project? This cannot be undone.');
    }
    const saved = await saveProject(currentId, { manual: true });
    const latest = useStore.getState();
    if (saved && latest.activeProjectId === currentId && !latest.hasUnsavedChanges()) return true;
    alert('Switch blocked: current workspace still has unsaved changes. Retry saving before switching.');
    return false;
  };

  /** The lobby owns the challenge UI; the server owns password verification and unlock cookies. */
  const handleSelectProject = async (projectId: string, opts: {
    requestPassword: RequestProjectPassword; signal: AbortSignal;
  }): Promise<boolean> => {
    if (!(await confirmProjectSwitch(projectId))) return false;
    for (;;) {
      useStore.setState({ isLoading: true });
      try {
        opts.signal.throwIfAborted();
        await loadProject(projectId, undefined, opts.signal);
        opts.signal.throwIfAborted();
        setUnlockedProjectId(projectId);
        setShowProjectSelector(false);
        setActiveProject(projectId);
        setResumeProjectId(undefined);
        return true;
      } catch (e: any) {
        if (opts.signal.aborted || e.name === 'AbortError') return false;
        if (e.message === 'PASSWORD_REQUIRED') {
          useStore.setState({ isLoading: false });
          let error: string | undefined;
          for (;;) {
            const password = await opts.requestPassword(error);
            if (password === null || opts.signal.aborted) { setResumeProjectId(undefined); return false; }
            try {
              await projectsApi.unlockProject(projectId, password, opts.signal);
              break;
            } catch (unlockError: any) {
              if (opts.signal.aborted) return false;
              error = unlockError.message === 'INVALID_PASSWORD' ? 'Incorrect password. Please try again.' : unlockError.status === 429
                ? 'Too many attempts. Please try again in 10 minutes.' : 'Unlock failed. Please try again.';
            }
          }
          continue;
        }
        if (isProjectNotFound(e)) {
          // The store shows the "project does not exist" notice; stay on the selector. The local entry is kept
          // (it may hold work that never reached the server), it is just not opened.
          setShowProjectSelector(true);
        } else {
          alert('Failed to load project: ' + e.message);
        }
        return false;
      } finally {
        useStore.setState({ isLoading: false });
      }
    }
  };

  // Returning to the hall refreshes the server's per-project counts, so every card shows current progress.
  const hallWasOpen = useRef(true);
  useEffect(() => {
    const reopened = showProjectSelector && !hallWasOpen.current;
    hallWasOpen.current = showProjectSelector;
    if (reopened && startupReady) void useStore.getState().fetchProjectList().catch(() => {});
  }, [showProjectSelector, startupReady]);

  useEffect(() => {
    const locked = (event: Event) => {
      const id = (event as CustomEvent<{ projectId: string }>).detail?.projectId;
      if (!id) return;
      setUnlockedProjectId(prev => prev === id ? null : prev);
      if (lobbyVisible || id !== activeProjectId) return;
      setResumeProjectId(id);
      setShowProjectSelector(true);
    };
    window.addEventListener('pahub:project-locked', locked);
    return () => window.removeEventListener('pahub:project-locked', locked);
  }, [activeProjectId, lobbyVisible]);

  useEffect(()=>{
    const denied=()=>{setUnlockedProjectId(null);setShowProjectSelector(true);setResumeProjectId(undefined);void useStore.getState().fetchProjectList();};
    window.addEventListener('pahub:project-access-denied',denied);
    return()=>window.removeEventListener('pahub:project-access-denied',denied);
  },[]);
  const handleOfflineMode = () => {
    setShowProjectSelector(false);
  };

  const handleLogoutAdmin = async () => {
    await logoutAdmin();
    const latest = useStore.getState();
    const active = latest.data.projects.find(p => p.id === latest.activeProjectId);
    if (active && (active.passwordProtected || active.conf?.passwordSet)) {
      // Admin bypasses project passwords without setting an unlock cookie; re-verify access immediately on logout.
      setUnlockedProjectId(null);
      setResumeProjectId(active.id);
      setShowProjectSelector(true);
    }
  };

  // ... (handleProjectSwitch remains same)

  // Edits save a few seconds after the last change; the fixed cadence stays as a backstop.
  // Keeps running while the Project Access Hall is open over the project.
  useEffect(() => {
    if (!activeProjectId) return;
    const projectId = activeProjectId;
    const save = () => {
      const state = useStore.getState();
      if (state.activeProjectId === projectId && state.isEditMode && state.hasUnsavedChanges() && !state.isLoading) void state.saveProject(projectId);
    };
    const stop = startAutosave(save, at => useStore.setState({nextAutosaveAt: at}));
    const edits = debounceEditSave(save);
    const unsubscribe = useStore.subscribe((state, prev) => {
      if ((state.data !== prev.data || state.reviewTracker !== prev.reviewTracker) && state.activeProjectId === projectId && state.hasUnsavedChanges()) edits.touch();
    });
    const hidden = () => { if (document.hidden) save(); };
    document.addEventListener('visibilitychange', hidden);
    window.addEventListener('pagehide', save);
    return () => { stop(); edits.stop(); unsubscribe(); document.removeEventListener('visibilitychange', hidden); window.removeEventListener('pagehide', save); };
  }, [activeProjectId]);

  useEffect(() => {
    // One stream per open project, kept across tab switches (switching tabs used to drop and reopen it, refetching everything).
    setRemoteUpdateCount(0);
    if (import.meta.env.MODE !== 'hub' || !activeProjectId || unlockedProjectId !== activeProjectId) return;
    const projectId = activeProjectId;
    const url = projectsApi.eventsUrl(projectId);
    let closed = false, retryDelay = 1000, retryTimer: ReturnType<typeof setTimeout> | undefined;
    let pollTimer: ReturnType<typeof setInterval> | undefined, mergeTimer: ReturnType<typeof setTimeout> | undefined;
    let controller: AbortController | undefined, probeController: AbortController | undefined, source: EventSource | undefined;
    let probing = false;
    const changedIds = new Set<string>(), foreignIds = new Set<string>();
    const stopStream = () => {
      closed = true; source?.close(); source = undefined; controller?.abort(); controller = undefined;
      probeController?.abort(); probeController = undefined;
      stopPoll();
      if (retryTimer) { clearTimeout(retryTimer); retryTimer = undefined; }
      if (mergeTimer) { clearTimeout(mergeTimer); mergeTimer = undefined; }
    };
    const revokeStream = () => {
      stopStream();
      setUnlockedProjectId(prev => prev === projectId ? null : prev);
    };
    const refreshPresence = () => { if (!closed && !document.hidden) void useStore.getState().refreshPcfPresence(projectId); };
    const enablePoll = () => {
      if (pollTimer || closed) return;
      pollTimer = setInterval(refreshPresence, document.hidden ? 60000 : 15000);
    };
    const stopPoll = () => { if (pollTimer) clearInterval(pollTimer); pollTimer = undefined; };
    // Conditional (ETag) read: when nothing changed the server answers 304 and nothing is merged.
    const fullRefresh = () => {
      window.dispatchEvent(new CustomEvent('pahub:project-changed', {detail:{projectId}}));
      void useStore.getState().refreshProjectPreservingDirty(projectId).catch(() => {});
      refreshPresence();
    };
    // A whole-project save announces every drawing; past this many ids one conditional full read is cheaper.
    const MAX_BY_ID = 200;
    const event = (name: string, data: any) => {
      if (closed) return;
      if (name === 'presence' && data?.drawings) {
        if (useStore.getState().activeProjectId === projectId) useStore.setState({ pcfPresence: data.drawings });
      } else if (name === 'drawing-changed' && typeof data?.drawingId === 'string') {
        window.dispatchEvent(new CustomEvent('pahub:project-changed', {detail:{projectId}}));
        changedIds.add(data.drawingId);
        if (!isOwnChange(projectId, data.drawingId, Array.isArray(data.fields) ? data.fields : [])) foreignIds.add(data.drawingId);
        if (!mergeTimer) mergeTimer = setTimeout(async () => {
          mergeTimer = undefined;
          const ids = [...changedIds]; changedIds.clear();
          const foreign = foreignIds.size; foreignIds.clear();
          const store = useStore.getState();
          // Only the drawings that changed; fall back to a full (conditional) read if that fails or the batch is huge.
          const merged = ids.length > MAX_BY_ID
            ? await store.refreshProjectPreservingDirty(projectId).catch(() => 0)
            : await store.refreshDrawingsPreservingDirty(projectId, ids).catch(() => store.refreshProjectPreservingDirty(projectId).catch(() => 0));
          // Count only other people's edits that actually changed something on screen.
          if (!closed && foreign > 0 && merged > 0) setRemoteUpdateCount(count => count + Math.min(foreign, merged));
        }, 100);
      }
    };
    const reconnect = () => {
      if (closed || retryTimer) return;
      enablePoll();
      retryTimer = setTimeout(() => { retryTimer = undefined; connect(); }, retryDelay);
      retryDelay = Math.min(30000, retryDelay * 2);
    };
    const connectFetch = async () => {
      controller = new AbortController();
      try {
        const response = await projectsApi.openEvents(projectId, controller.signal);
        if (!response.ok || !response.body) throw Error('Project event stream unavailable');
        retryDelay = 1000; stopPoll(); fullRefresh();
        const reader = response.body.getReader(), decoder = new TextDecoder(); let buffer = '';
        while (!closed) {
          const part = await reader.read(); if (part.done) break;
          buffer += decoder.decode(part.value, { stream: true });
          let boundary;
          while ((boundary = buffer.indexOf('\n\n')) >= 0) {
            const frame = buffer.slice(0, boundary); buffer = buffer.slice(boundary + 2);
            const type = frame.match(/^event: (.+)$/m)?.[1]; const payload = frame.match(/^data: (.+)$/m)?.[1];
            if (type && payload) { try { event(type, JSON.parse(payload)); } catch {} }
          }
        }
        if (!closed) throw Error('Project event stream ended');
      } catch (err: any) {
        if (closed) return;
        if (err?.status === 401 || err?.status === 403) { revokeStream(); return; }
        reconnect();
      }
    };
    function connect() {
      if (closed) return;
      if (apiClient.hasToken()) { void connectFetch(); return; }
      source = new EventSource(url);
      source.addEventListener('presence', e => { try { event('presence', JSON.parse((e as MessageEvent).data)); } catch {} });
      source.addEventListener('project-config-changed', () => fullRefresh());
      source.addEventListener('drawing-changed', e => { try { event('drawing-changed', JSON.parse((e as MessageEvent).data)); } catch {} });
      source.onopen = () => { retryDelay = 1000; stopPoll(); fullRefresh(); };
      source.onerror = () => {
        source?.close(); source = undefined;
        if (closed || probing) return;
        // Probe presence even when hidden or loading so any 401/403 stops reconnection immediately.
        probing = true;
        probeController?.abort();
        probeController = new AbortController();
        const signal = probeController.signal;
        void pcfApi.refreshPresence(projectId, signal).then(result => {
          if (closed) return;
          if (useStore.getState().activeProjectId === projectId) {
            useStore.setState({
              pcfPresence: Object.fromEntries(Object.entries(result.drawings).map(([id, people]) => [id, (people as unknown[]).length])),
            });
          }
          if (useStore.getState().session?.mode === 'kjx') { void useStore.getState().refreshSession(); void useStore.getState().fetchProjectList(); }
          reconnect();
        }, (err: any) => {
          if (closed) return;
          if (err?.status === 401 || err?.status === 403) { revokeStream(); return; }
          if (useStore.getState().session?.mode === 'kjx') { void useStore.getState().refreshSession(); void useStore.getState().fetchProjectList(); }
          reconnect();
        }).finally(() => {
          probing = false;
          if (probeController?.signal === signal) probeController = undefined;
        });
      };
    }
    const onVisibility = () => {
      if (document.hidden) {
        if (pollTimer) { clearInterval(pollTimer); pollTimer = setInterval(refreshPresence, 60000); }
      } else { fullRefresh(); if (pollTimer) { clearInterval(pollTimer); pollTimer = setInterval(refreshPresence, 15000); } }
    };
    const onLocked = (event: Event) => {
      if ((event as CustomEvent<{ projectId: string }>).detail?.projectId === projectId) revokeStream();
    };
    const onDenied = () => revokeStream();
    document.addEventListener('visibilitychange', onVisibility);
    window.addEventListener('pahub:project-locked', onLocked);
    window.addEventListener('pahub:project-access-denied', onDenied);
    // The project was just loaded; the first open of the stream does the (conditional) catch-up read.
    refreshPresence(); connect();
    return () => {
      stopStream();
      document.removeEventListener('visibilitychange', onVisibility);
      window.removeEventListener('pahub:project-locked', onLocked);
      window.removeEventListener('pahub:project-access-denied', onDenied);
    };
  }, [activeProjectId, unlockedProjectId]);


  const handleGlobalRefresh = async () => {
    useStore.setState({ isLoading: true });
    try {
      await fetchProjectList();
    } catch (e) {
      console.error(e);
    } finally {
      useStore.setState({ isLoading: false });
    }
  };

  const handleAddProject = async () => {
    const name = prompt('Enter Hull Number or Project Name (e.g. PG-VLEC-H2684):');
    if (name && await confirmProjectSwitch()) {
      const beforeIds = new Set(useStore.getState().data.projects.map(project => project.id));
      addProject(name);
      const newProject = useStore.getState().data.projects.find(project => !beforeIds.has(project.id));
      if (!newProject) return;
      try {
        const saved = await saveProject(newProject.id, { manual: true });
        if (!saved) { alert('Workspace was not saved. Reload and try again.'); return; }
        await loadProject(newProject.id);
        setUnlockedProjectId(newProject.id);
        setShowProjectSelector(false);
      } catch (error) {
        alert('Could not open the new workspace: ' + (error instanceof Error ? error.message : String(error)));
      }
    }
  };

  const isNbinsTab =
    activeTab === 'drawings' ||
    activeTab === 'dailylog' ||
    activeTab === 'tracker' ||
    activeTab === 'comments' ||
    activeTab === 'settings';

  return (
    <div className="paShell text-slate-900 selection:bg-teal-100 selection:text-teal-900 font-sans">

      <style>{`
        @media print {
          * {
            -webkit-print-color-adjust: exact !important;
            print-color-adjust: exact !important;
          }
        }
      `}</style>

      {projectNotice && (
        <div role="alert" data-testid="project-not-found" className="fixed left-1/2 top-4 z-[10001] flex w-[min(92vw,640px)] -translate-x-1/2 items-start justify-between gap-3 rounded-xl border border-rose-200 bg-rose-50 px-4 py-3 text-xs font-semibold text-rose-900 shadow-lg">
          <span>{projectNotice.message}</span>
          {projectNotice.requiresReload && <button className="shrink-0 rounded border border-rose-300 px-2 py-1" onClick={() => { if (!window.confirm('Discard unsaved changes and reload this workspace?')) return; useStore.setState({ _dirtyDrawingIds: new Set(), _dirtyDrawingFields: {}, _dirtyDrawingBase: {}, _deletedDrawingIds: new Set(), _deletedDrawingRevisions: {}, _dirtyConf: false, _dirtyConfKeys: new Set(), _dirtyConfBase: {}, _dirtyTracker: false, _dirtyTrackerDrawingIds: new Set(), reviewTracker: {} }); window.location.reload(); }}>Reload workspace</button>}
          <button className="shrink-0 rounded px-2 py-1 text-rose-800 hover:bg-white/70" onClick={clearProjectNotice} aria-label="Dismiss project notice">×</button>
        </div>
      )}
      {/* Project Access Hall (project selector) */}
      {lobbyVisible && (
        <ProjectLobby
          cards={lobbyCards}
          loading={isLoading}
          open={showProjectSelector}
          logoSrc="/pg-logo.jpg"
          manualHref="/manual/"
          showNoProjectsNote={data.projects.length === 0}
          autoSelectId={startupReady ? resumeProjectId : undefined}
          onSelect={(id, _motionSettled, requestPassword, signal) => handleSelectProject(id, { requestPassword, signal })}
          canCreate={session?.mode !== 'kjx' || Boolean(session.permissions?.includes('project.create'))}
          onCreate={handleAddProject}
          onRefresh={handleGlobalRefresh}
          onOffline={handleOfflineMode}
          backLabel={hallReturnName && activeProjectId ? hallReturnName : undefined}
          onBack={() => { setHallReturnName(null); setShowProjectSelector(false); }}
          onLaunchStart={() => { setHallReturnName(null); setLobbyLaunching(true); }}
          onLaunchEnd={() => setLobbyLaunching(false)}
        />
      )}
      {/* Full Screen Loading Overlay */}
      {isLoading && !lobbyVisible && (
        <div className="fixed inset-0 z-[9999] flex items-center justify-center bg-slate-900/20 backdrop-blur-md animate-in fade-in duration-300">
          <div className="bg-white rounded-3xl border-2 border-teal-200 shadow-2xl p-8 max-w-md mx-4">
            <div className="flex flex-col items-center gap-4">
              <div className="relative w-16 h-16">
                <div className="absolute inset-0 border-4 border-teal-100 rounded-full"></div>
                <div className="absolute inset-0 border-4 border-teal-600 rounded-full border-t-transparent animate-spin"></div>
                <Cloud className="absolute inset-0 m-auto text-teal-600 animate-pulse" size={28} />
              </div>
              <div className="text-center">
                <h3 className="text-lg font-[1000] text-slate-900 uppercase tracking-wider mb-2">Syncing Data</h3>
                <p className="text-sm font-bold text-slate-500 uppercase tracking-widest">Synchronizing with Server...</p>
              </div>
              <div className="w-full bg-slate-100 rounded-full h-1.5 overflow-hidden">
                <div className="h-full bg-gradient-to-r from-teal-500 to-teal-600 rounded-full animate-pulse w-full"></div>
              </div>
              <p className="text-xs text-slate-400 text-center mt-2">Uploading/Downloading latest project data</p>
            </div>
          </div>
        </div>
      )}

      {/* Navigation Header (Floating Frosted-Teal TopBar) */}
      <header className="topbar nb-scope no-print">
        <div className="topbarBrand">
          <button
            type="button"
            className="topbarBrandLink"
            aria-label="Plan Approval Platform: Inventory"
            onClick={() => setActiveTab('drawings')}
          >
            <div className="topbarLogo">
              <img
                src="/pg-logo.jpg"
                alt="PG SHIPMANAGEMENT PTE. LTD. Logo"
              />
            </div>
            <div className="topbarBrandText">
              <h1 className="brand">
                PLAN APPROVAL <span>PLATFORM</span>
              </h1>
              <p className="eyebrow topbarTagline">Technical Intelligence System</p>
            </div>
          </button>
        </div>

        <div ref={navSlotRef} className="topbarNavSlot">
          {/* Main Navigation Tabs */}
          <nav
            ref={navRef}
            data-primary-nav
            data-compact={compactNav}
            aria-label="Main navigation"
            className="navPills primary-nav topbarPrimaryNav"
          >
            <button
              type="button"
              onClick={() => setActiveTab('drawings')}
              aria-label="Inventory"
              aria-current={activeTab === 'drawings' ? 'page' : undefined}
              title="Inventory"
              data-tooltip="Inventory"
              className={`pill${activeTab === 'drawings' ? ' active' : ''}`}
            >
              <FileStack size={14} strokeWidth={2.5} className="pillIcon" />
              <span className="pillLabel nav-label">Inventory</span>
            </button>
            <button
              type="button"
              onClick={() => setActiveTab('activity')}
              aria-label="Activity"
              aria-current={activeTab === 'activity' ? 'page' : undefined}
              title="Activity Report"
              data-tooltip="Activity"
              className={`pill${activeTab === 'activity' ? ' active' : ''}`}
            >
              <TrendingUp size={14} strokeWidth={2.5} className="pillIcon" />
              <span className="pillLabel nav-label">Activity</span>
            </button>
            <button
              type="button"
              onClick={() => setActiveTab('dailylog')}
              aria-label="Log"
              aria-current={activeTab === 'dailylog' ? 'page' : undefined}
              title="Daily Change Log"
              data-tooltip="Log"
              className={`pill${activeTab === 'dailylog' ? ' active' : ''}`}
            >
              <Calendar size={14} strokeWidth={2.5} className="pillIcon" />
              <span className="pillLabel nav-label">Log</span>
            </button>
            <button
              type="button"
              onClick={() => setActiveTab('tracker')}
              aria-label="Tracker"
              aria-current={activeTab === 'tracker' ? 'page' : undefined}
              title="Review Tracker"
              data-tooltip="Tracker"
              className={`pill${activeTab === 'tracker' ? ' active' : ''}`}
            >
              <ClipboardCheck size={14} strokeWidth={2.5} className="pillIcon" />
              <span className="pillLabel nav-label">Tracker</span>
            </button>
            <button
              type="button"
              onClick={() => setActiveTab('comments')}
              aria-label="Comments"
              aria-current={activeTab === 'comments' ? 'page' : undefined}
              title="Comments register"
              data-tooltip="Comments"
              className={`pill${activeTab === 'comments' ? ' active' : ''}`}
            >
              <MessageSquare size={14} strokeWidth={2.5} className="pillIcon" />
              <span className="pillLabel nav-label">Comments</span>
            </button>
            {(session?.mode !== 'kjx' || canConfigure) && (
              <button
                type="button"
                onClick={() => canConfigure && setActiveTab('settings')}
                aria-label="Config"
                aria-current={activeTab === 'settings' ? 'page' : undefined}
                disabled={!canConfigure}
                title={!isEditMode ? 'Administrator permission required' : 'Configuration'}
                data-tooltip="Config"
                className={`pill${activeTab === 'settings' ? ' active' : ''}`}
              >
                {!isEditMode ? <Lock size={14} className="pillIcon" /> : <SettingsIcon size={14} strokeWidth={2.5} className="pillIcon" />}
                <span className="pillLabel nav-label">Config</span>
              </button>
            )}
            <button
              type="button"
              onClick={() => setActiveTab('manual')}
              aria-label="Guide"
              aria-current={activeTab === 'manual' ? 'page' : undefined}
              title="Guide"
              data-tooltip="Guide"
              className={`pill${activeTab === 'manual' ? ' active' : ''}`}
            >
              <BookOpen size={14} strokeWidth={2.5} className="pillIcon" />
              <span className="pillLabel nav-label">Guide</span>
            </button>
          </nav>
        </div>

        <div className="paTopbarRight">
          <button
            type="button"
            onClick={() => { setHallReturnName(currentProject?.name || null); setShowProjectSelector(true); }}
            className="paVesselBtn"
            title={currentProject?.name || 'Select Project'}
            aria-label={(currentProject ? `Switch project: ${currentProject.name}` : 'Select Project') +
              (hasUnsavedChanges ? `, ${getUnsavedChangesCount} unsaved changes` : '')}
          >
            {/* Unsaved changes badge */}
            {hasUnsavedChanges && (
              <span className="paUnsavedBadge" aria-hidden="true">
                {getUnsavedChangesCount}
              </span>
            )}
            <Layers size={16} strokeWidth={2.1} aria-hidden="true" />
            <span className="paVesselCopy">
              <span className="paVesselLabel">Project</span>
              <span className="paVesselName">{currentProject?.name || 'Select Project'}</span>
            </span>
            <ChevronDown size={14} aria-hidden="true" />
          </button>
          <div className="paTopbarUtilities">
            {session?.mode === 'kjx' && currentProject && !lobbyVisible && (
              <GlobalSearch projectId={currentProject.id} projectName={currentProject.name} />
            )}
            {session?.mode !== 'kjx' && (
              <button
                type="button"
                onClick={() => isEditMode ? void handleLogoutAdmin() : setShowAdminLogin(true)}
                title={isEditMode ? 'Sign out of the administrator session' : 'Administrator permission required'}
                aria-pressed={isEditMode}
                data-admin-session={isEditMode ? 'admin' : 'reviewer'}
                className={`pill topbarAction${isEditMode ? ' paTopbarAction--admin' : ''}`}
              >
                {isEditMode ? <Unlock size={14} strokeWidth={2.5} className="pillIcon" /> : <Lock size={14} strokeWidth={2.5} className="pillIcon" />}
                <span className="pillLabel">{isEditMode ? 'Administrator' : 'Reviewer'}</span>
              </button>
            )}
            {/* The mobile shortcut opens the manual as its own page. */}
            <a
              href="/manual/"
              target="_blank"
              rel="noopener"
              title="Guide"
              aria-label="Guide"
              data-testid="mobile-manual-link"
              className="paToolbarIcon paMobileGuide"
            >
              <BookOpen size={16} strokeWidth={2.2} aria-hidden="true" />
            </a>
            <IdentityMenu />
          </div>
        </div>
      </header>

      {/* Main Container */}
      {isNbinsTab ? (
        <main className="nb-scope paMainScroll">
          {sharedCalendar && currentProject && ['drawings', 'tracker'].includes(activeTab) && (
            <CalendarNotice calendar={sharedCalendar} days={Math.max(currentProject.conf.roundACycle, currentProject.conf.otherRoundsCycle)} holidays={currentProject.conf.holidays || []} />
          )}
          {remoteUpdateCount > 0 && ['drawings', 'tracker'].includes(activeTab) && (
            <div className="paNoticeBar paNoticeBar--info">
              <span>Updated by others · {remoteUpdateCount} drawings</span>
              <button type="button" className="paNoticeClose" onClick={() => setRemoteUpdateCount(0)} aria-label="Dismiss update notice">×</button>
            </div>
          )}
          <SaveConflictNotice variant="nb" />
          <div className="workspace">
            {activeTab === 'drawings' && <DrawingList />}
            {activeTab === 'comments' && (
              <Suspense fallback={<LazyTabFallback />}>
                <ErrorBoundary>
                  <Comments key={activeProjectId || 'no-project'} projectId={activeProjectId} />
                </ErrorBoundary>
              </Suspense>
            )}
            {activeTab === 'settings' && (
              <Suspense fallback={<LazyTabFallback />}>
                <Settings />
              </Suspense>
            )}
            {activeTab === 'dailylog' && (
              <Suspense fallback={<LazyTabFallback />}>
                <DailyLogReport />
              </Suspense>
            )}
            {activeTab === 'tracker' && (
              <Suspense fallback={<LazyTabFallback />}>
                <ReviewTracker onLogoutAdmin={handleLogoutAdmin} />
              </Suspense>
            )}
          </div>
        </main>
      ) : (
        <main className="flex-1 flex flex-col overflow-auto px-6 py-4">
          <div className={'max-w-[1800px] mx-auto w-full flex-1 flex flex-col gap-4' + (activeTab === 'manual' ? ' min-h-0' : '')}>
            <SaveConflictNotice variant="legacy" />
            <div className="flex-1 rounded-[2rem] border border-white/70 shadow-[0_24px_80px_-28px_rgba(15,118,110,0.28)] overflow-hidden flex flex-col bg-white/92 backdrop-blur-xl">
              {activeTab === 'activity' && (
                <Suspense fallback={<LazyTabFallback />}>
                  <ErrorBoundary>
                    <ActivityReport />
                  </ErrorBoundary>
                </Suspense>
              )}
              {activeTab === 'manual' && (
                <Suspense fallback={<LazyTabFallback />}>
                  <Manual />
                </Suspense>
              )}
            </div>
          </div>
        </main>
      )}

      {/* Footer */}
      <footer className="bottomStatusBar nb-scope no-print">
        <div className="paBottomLeft">
          <div className="paBottomMeta">
            <span>© 2025</span>
            <span className="paBottomBrand">PG SHIPMANAGEMENT</span>
          </div>
          <div className="paBottomMeta">
            <Layers size={12} />
            <span>Entities Logged: {currentProject?.drawings?.length || 0}</span>
          </div>
          <div className="paBottomMeta">
            <span className="paBottomDot" aria-hidden="true" />
            <span>Developped by Kevin @ Newbuilding</span>
          </div>
          <SaveStatusBar />
        </div>

        <div className="paBottomRight">
          <span className="appVersion appVersion--inline">
            <Code size={11} style={{ verticalAlign: '-2px', marginRight: 5 }} />
            PA-V3.1-LTD
          </span>
        </div>
      </footer>

      <AuthNotice />
      {session?.mode !== 'kjx' && <AdminLoginDialog open={showAdminLogin} onClose={() => setShowAdminLogin(false)} />}

      {/* Unsaved Changes Indicator */}
      <UnsavedChangesIndicator />
    </div >
  );
};

export default App;
