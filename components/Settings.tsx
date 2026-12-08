import React, { useEffect, useMemo, useRef, useState } from 'react';
import { useStore } from '../store';
import {
  Activity,
  Calendar,
  CalendarDays,
  CheckCircle,
  Clock,
  Database,
  Download,
  HeartPulse,
  Info,
  Lock,
  Plus,
  RefreshCw,
  Save,
  Send,
  ShieldCheck,
  Trash2,
  Upload,
  UserCheck,
  Users,
} from 'lucide-react';
import { format } from 'date-fns';
import { downloadProjectBackup, parseProjectBackup } from '../services/data/localProjectFile';
import { calculateDeadline, reviewCycleDays } from '../lib/deadline';
import { projectsApi } from '../services/api/projectsApi';
import { TeamRosterPicker } from './TeamRosterPicker';
import { useToast } from './nbins/Toast';
import { riseIndex } from './nbins/motion';
import type { Reviewer } from '../types';

export const Settings: React.FC = () => {
  const {
    data,
    updateSettings,
    updateProjectConfig,
    batchUpdateDrawings,
    saveActiveProject,
    loadProject,
    isLoading,
    activeProjectId,
    restoreProject,
    reviewTracker,
  } = useStore();
  const toast = useToast();
  const fileInputRef = useRef<HTMLInputElement>(null);

  const project = data.projects.find(p => p.id === activeProjectId);
  const activeSettings = project?.conf || data.settings;

  const [newReviewer, setNewReviewer] = useState('');
  const [newHoliday, setNewHoliday] = useState('');
  const [passwordDraft, setPasswordDraft] = useState('');
  const [passwordBusy, setPasswordBusy] = useState(false);
  const [passwordNotice, setPasswordNotice] = useState('');

  const isAdmin = useStore(state => state.can('settings.write'));
  const kjx = useStore(state => state.session?.mode === 'kjx');
  const canSetupTeam = useStore(state => state.can('team.setup'));

  const roster = (activeSettings.reviewers || []).map(person =>
    typeof person === 'string' ? { id: person, name: person } : person
  );

  const addDirectoryReviewer = (person: Reviewer) => {
    const reviewers = [...(activeSettings.reviewers || []).filter(r => r.id !== person.id), person];
    const changes = { reviewers };
    if (project) updateProjectConfig(project.id, changes);
    else updateSettings(changes);
  };

  const passwordRequest = useRef<AbortController | null>(null);
  useEffect(() => {
    setPasswordDraft('');
    setPasswordNotice('');
    setPasswordBusy(false);
    return () => passwordRequest.current?.abort();
  }, [activeProjectId, isAdmin]);

  const savePassword = async (clear = false) => {
    if (!project || !isAdmin || passwordBusy || (!clear && !passwordDraft.trim())) return;
    const projectId = project.id;
    const controller = new AbortController();
    passwordRequest.current = controller;
    setPasswordBusy(true);
    setPasswordNotice('');
    try {
      const saved = await projectsApi.saveDelta(
        projectId,
        {
          conf: { password: clear ? '' : passwordDraft },
          confBase: { passwordVersion: project.conf.passwordVersion },
        },
        controller.signal
      );
      controller.signal.throwIfAborted();
      if (!saved.conf) throw new Error('The server did not return the password status');
      const { passwordSet, passwordVersion } = saved.conf;
      // Only adopt credential status; other unsaved Config edits remain untouched.
      useStore.setState(state => ({
        data: {
          ...state.data,
          projects: state.data.projects.map(p =>
            p.id === projectId
              ? { ...p, passwordProtected: passwordSet, conf: { ...p.conf, passwordSet, passwordVersion } }
              : p
          ),
        },
      }));
      setPasswordDraft('');
      setPasswordNotice(clear ? 'Project password cleared' : 'Project password set');
    } catch (error) {
      if (!controller.signal.aborted) {
        setPasswordNotice('Save failed: ' + (error instanceof Error ? error.message : String(error)));
      }
    } finally {
      if (!controller.signal.aborted) setPasswordBusy(false);
      if (passwordRequest.current === controller) passwordRequest.current = null;
    }
  };

  const activeDisciplines = useMemo(() => {
    if (!project) return [];
    return Array.from(
      new Set([
        ...project.drawings.map(d => d.discipline),
        ...Object.keys(activeSettings.disciplineDefaults || {}),
        ...Object.keys(project.conf.defaultAssignees || {}),
      ])
    )
      .filter(Boolean)
      .sort();
  }, [project, activeSettings.disciplineDefaults]);

  const handleExecutePush = async () => {
    const success = await saveActiveProject('');
    if (success) {
      toast.success('Project successfully synced to Cloud.');
    } else {
      const state = useStore.getState();
      const status = state.activeProjectId ? state.saveStatuses[state.activeProjectId] : undefined;
      toast.error('Save to Cloud failed: ' + (status?.reason || state.error || 'unknown error') + '. Your changes are still on this computer.');
    }
  };

  const addItem = (type: 'reviewers' | 'holidays', value: string, setter: (v: string) => void) => {
    if (type === 'reviewers') {
      const list = (activeSettings.reviewers || []) as Array<Reviewer | string>;
      const exists = list.some(r => (typeof r === 'string' ? r === value : r.name === value));
      if (value && !exists) {
        const entry = { id: value.toLowerCase().replace(/\s+/g, '_'), name: value };
        const newList = [...list, entry];
        if (project) updateProjectConfig(project.id, { reviewers: newList as Reviewer[] });
        else updateSettings({ reviewers: newList as Reviewer[] });
        setter('');
      }
    } else {
      const list = (activeSettings[type] || []) as string[];
      if (value && !list.includes(value)) {
        if (project) updateProjectConfig(project.id, { [type]: [...list, value] });
        else updateSettings({ [type]: [...list, value] });
        setter('');
      }
    }
  };

  const removeItem = (type: 'reviewers' | 'holidays', value: string) => {
    if (type === 'reviewers') {
      const list = (activeSettings.reviewers || []) as Array<Reviewer | string>;
      const removed = list.find(r => (typeof r === 'string' ? r : r.id) === value || (typeof r === 'string' ? r : r.name) === value);
      // Assignments may hold the reviewer's id (signed-in mode) or name (classic mode).
      const keys = new Set([value, ...(removed ? [typeof removed === 'string' ? removed : removed.id, typeof removed === 'string' ? removed : removed.name] : [])]);
      const newList = list.filter(r => {
        const rId = typeof r === 'string' ? r : r.id;
        const rName = typeof r === 'string' ? r : r.name;
        return rId !== value && rName !== value;
      }) as Reviewer[];
      if (project) {
        const assigned = project.drawings.filter(d => (d.assignees || []).some(a => keys.has(a)));
        const label = removed ? (typeof removed === 'string' ? removed : removed.name) : value;
        if (assigned.length > 0) {
          const reviewing = assigned.filter(d => d.status === 'Reviewing').length;
          const ok = window.confirm(
            `${label} is assigned to ${assigned.length} drawing(s)` + (reviewing ? `, ${reviewing} still in Reviewing` : '') + '.\n\n' +
            'Removing them also takes them off those drawings and clears their sign-offs, so nothing waits on someone who is no longer on the team.\n\nContinue?'
          );
          if (!ok) return;
          batchUpdateDrawings(assigned.map(d => ({ id: d.id, changes: { assignees: (d.assignees || []).filter(a => !keys.has(a)) } })));
        }
        updateProjectConfig(project.id, {
          reviewers: newList,
          disciplineDefaults: Object.fromEntries(
            Object.entries(project.conf.disciplineDefaults || {}).filter(([, id]) => !keys.has(id as string))
          ),
          defaultAssignees: Object.fromEntries(
            Object.entries(project.conf.defaultAssignees || {}).map(([discipline, ids]) => [
              discipline,
              (ids || []).filter(id => !keys.has(id)),
            ])
          ),
        });
      } else {
        updateSettings({ reviewers: newList });
      }
    } else {
      const list = (activeSettings[type] || []) as string[];
      const newList = list.filter(v => v !== value);
      if (project) updateProjectConfig(project.id, { [type]: newList });
      else updateSettings({ [type]: newList });
    }
  };

  const removeRosterMember = async (person: Reviewer) => {
    if (!canSetupTeam) return;
    if (!kjx) {
      removeItem('reviewers', person.id);
      return;
    }
    if (
      !project ||
      !window.confirm('Remove ' + person.name + ' from this project and clear their drawing assignments and defaults?')
    ) {
      return;
    }
    try {
      const saved = await useStore.getState().saveProject(project.id, { manual: true });
      if (!saved) {
        toast.error('Save failed or awaits confirmation. Use Save Now before removing a member.');
        return;
      }
      await projectsApi.deleteReviewer(project.id, person.id);
      await loadProject(project.id);
    } catch (error) {
      toast.error('Unable to remove reviewer: ' + String(error));
    }
  };

  const updateDisciplineDefault = (discipline: string, reviewer: string) => {
    const next = { ...(activeSettings.disciplineDefaults || {}), [discipline]: reviewer };
    if (project) updateProjectConfig(project.id, { disciplineDefaults: next });
    else updateSettings({ disciplineDefaults: next });
  };

  const updatePolicy = (key: 'roundACycle' | 'otherRoundsCycle', val: number) => {
    if (project) updateProjectConfig(project.id, { [key]: val });
    else updateSettings({ [key]: val });
  };

  const handleLocalBackup = () => {
    if (!project) {
      toast.error('No active project to backup.');
      return;
    }
    downloadProjectBackup(project, reviewTracker);
  };

  const handleLocalRestore = (event: React.ChangeEvent<HTMLInputElement>) => {
    const file = event.target.files?.[0];
    if (!file) return;

    const reader = new FileReader();
    reader.onload = e => {
      try {
        const content = e.target?.result as string;
        const payload = parseProjectBackup(content);
        restoreProject(payload.project);

        if (payload.reviewTracker && Object.keys(payload.reviewTracker).length > 0) {
          const trackerDrawingIds = new Set(Object.keys(payload.reviewTracker));
          useStore.setState({
            reviewTracker: payload.reviewTracker,
            _dirtyTracker: true,
            _dirtyTrackerDrawingIds: trackerDrawingIds,
          });
        }

        const trackerInfo = payload._backupVersion && payload._backupVersion >= 2 ? ' (including Tracker)' : '';
        toast.info(
          `Project "${payload.project.name}" restored locally${trackerInfo}. Use "Save to Cloud" to save to the server.`
        );
      } catch (err) {
        toast.error('Restoration failed: ' + (err instanceof Error ? err.message : 'Malformed JSON file'));
      }
      if (fileInputRef.current) fileInputRef.current.value = '';
    };
    reader.readAsText(file);
  };

  const handleCloudFetch = async () => {
    if (!activeProjectId) return;
    // Unsaved edits are kept on a normal fetch; throwing them away is a separate, explicit choice.
    const unsaved = useStore.getState().getUnsavedChangesCount();
    let discard = false;
    if (unsaved > 0) {
      discard = window.confirm(
        `You have ${unsaved} unsaved change(s) on this computer.\n\n` +
        'OK: discard them and load the server copy.\nCancel: keep them (they are not touched).'
      );
      if (!discard) return;
    }
    try {
      if (discard) await useStore.getState().discardUnsavedChanges(activeProjectId);
      else await loadProject(activeProjectId);
      toast.success(discard ? 'Local changes discarded. Loaded the server copy.' : 'Cloud fetch complete.');
    } catch (e: unknown) {
      toast.error(`Cloud fetch failed: ${e instanceof Error ? e.message : String(e)}`);
    }
  };

  const handleFixDeadline = async () => {
    if (!project) return;
    const confirmed = window.confirm(
      '🔧 Fix Deadline\n\n' +
        'This recalculates the deadline of every drawing in Reviewing,\n' +
        'based on when it last entered Reviewing.\n\n' +
        (kjx
          ? 'Changes will be saved automatically.\n\n'
          : '⚠️ Note: after the fix, click "Save to Cloud" to save it to the server.\n\n') +
        'Continue?'
    );
    if (!confirmed) return;

    const conf = project.conf || data.settings;
    let fixedCount = 0;

    project.drawings.forEach(drawing => {
      if (drawing.status === 'Reviewing') {
        const statusHistory = drawing.statusHistory || [];
        const latestReviewingLog = [...statusHistory]
          .reverse()
          .find(log => log.content.includes('Status:') && log.content.includes('-> Reviewing'));

        if (latestReviewingLog) {
          const startDate = new Date(latestReviewingLog.createdAt);
          const cycleDays = reviewCycleDays(drawing.currentRound || 'A', conf);
          const newDeadline = calculateDeadline(startDate, cycleDays, conf.holidays || []);
          useStore.getState().updateDrawing(drawing.id, {
            reviewDeadline: newDeadline.toISOString(),
          });
          fixedCount++;
        }
      }
    });

    const saved = kjx ? await useStore.getState().saveProject(project.id, { manual: true }) : false;
    if (kjx) {
      if (saved) {
        toast.success(`Updated ${fixedCount} drawing(s). Changes saved.`);
      } else {
        toast.info(`Updated ${fixedCount} drawing(s). Save failed or awaits confirmation; use Save Now to retry.`);
      }
    } else {
      toast.success(`Fixed the deadline of ${fixedCount} drawing(s). Click "Save to Cloud" to save it to the server.`);
    }
  };

  const healthStats = useMemo(() => {
    const totalReviewers = activeSettings.reviewers.length;
    const assignedDisciplines = activeDisciplines.filter(d => activeSettings.disciplineDefaults[d]);
    const assignmentCoverage =
      activeDisciplines.length > 0 ? (assignedDisciplines.length / activeDisciplines.length) * 100 : 0;
    const hasPassword = !!project?.conf.passwordSet;
    const hasHolidays = activeSettings.holidays.length > 0;

    return {
      roster: totalReviewers > 0,
      coverage: assignmentCoverage === 100,
      security: hasPassword,
      holidays: hasHolidays,
      score: [totalReviewers > 0, assignmentCoverage === 100, hasPassword, hasHolidays].filter(Boolean).length,
    };
  }, [activeSettings, activeDisciplines, project?.conf.passwordSet]);

  return (
    <div data-testid="settings-page" className="paConfigPage">
      <header className="hero nbRise">
        <div className="heroMain">
          <p className="eyebrow">
            {project ? `Editing: ${project.name} Config` : 'Global Default Config'} ·{' '}
            {kjx ? 'Hub Directory Mode' : 'Standalone Mode'}
          </p>
          <h1 className="paConfigHeroTitle">
            Project <em>Configuration</em>
          </h1>
          <p className="heroProject">
            {project
              ? `${project.name} — Review policy, team roster, discipline leads, ship milestones & local backups`
              : 'Global defaults — Template review cycle, team roster & public holidays'}
          </p>
        </div>

        <div className="heroMeta">
          <div className="paHeroRulerWrap" title="Configuration integrity score">
            <div className="paHeroRulerHead">
              <span className="nbLabel">Integrity</span>
              <span className="paHeroRulerPct">{healthStats.score}/4</span>
            </div>
            <div className="nbRuler">
              <i style={{ '--p': healthStats.score / 4 } as React.CSSProperties} />
            </div>
          </div>
          <span className={`nbTag ${project ? 'nbTag--accent' : 'nbTag--muted'}`}>
            {project ? `Hull: ${project.name}` : 'Global Template'}
          </span>
        </div>
      </header>

      <div className="paConfigGrid">
        {/* 1. Project Settings: Data Management + Project Configuration + Security */}
        <section className="nbCard paConfigCard nbRise" style={riseIndex(0)}>
          <div className="paConfigCardHead">
            <div className="paConfigCardTitleGroup">
              <span className="paConfigCardIcon" aria-hidden="true">
                <Database size={15} />
              </span>
              <h2 className="paConfigCardHeading">Project Settings</h2>
            </div>
          </div>

          <div className="paConfigCardBody">
            <div className="paConfigSubblock">
              <h3 className="paConfigSubheading">Data Management</h3>
              <div className="paConfigHullLine">
                <span>Hull</span>
                <span className="paConfigHullValue">{project?.name || 'Unset'}</span>
              </div>

              {!kjx && (
                <div className="paConfigBtnGrid">
                  <button
                    type="button"
                    onClick={handleExecutePush}
                    disabled={isLoading || !project}
                    className="nbButton nbButton--primary"
                  >
                    <Send size={13} aria-hidden="true" /> Save to Cloud
                  </button>
                  <button
                    type="button"
                    onClick={handleCloudFetch}
                    disabled={isLoading || !project}
                    className="nbButton"
                  >
                    <Download size={13} aria-hidden="true" /> Cloud Fetch
                  </button>
                </div>
              )}

              {project ? (
                <div className="paConfigScopeBox">
                  <ShieldCheck size={12} aria-hidden="true" />
                  <span>Editing: {project.name} Config</span>
                </div>
              ) : (
                <div className="paConfigScopeBox paConfigScopeBox--global">
                  <span>Global Default Config</span>
                </div>
              )}

              <div className="paConfigBtnGrid">
                {(!kjx || isAdmin) && (
                  <button
                    type="button"
                    onClick={handleLocalBackup}
                    disabled={!project}
                    className="nbButton"
                  >
                    <Save size={13} aria-hidden="true" /> Local Backup
                  </button>
                )}
                {!kjx && (
                  <>
                    <button
                      type="button"
                      onClick={() => fileInputRef.current?.click()}
                      className="nbButton nbButton--primary"
                    >
                      <Upload size={13} aria-hidden="true" /> Local Restore
                    </button>
                    <input
                      type="file"
                      ref={fileInputRef}
                      onChange={handleLocalRestore}
                      accept=".json"
                      className="paConfigHiddenInput"
                    />
                  </>
                )}
              </div>

              {(!kjx || isAdmin) && (
                <button
                  type="button"
                  onClick={handleFixDeadline}
                  disabled={!project}
                  className="nbButton paConfigBtnFull paConfigWarnBtn"
                >
                  <RefreshCw size={13} aria-hidden="true" /> Fix Deadline
                </button>
              )}
            </div>

            <div className="paConfigDivider" />

            <div className="paConfigSubblock">
              <h3 className="paConfigSubheading">Project Configuration</h3>

              <div className="paConfigFieldStack">
                <label htmlFor="config-report-name" className="nbLabel paConfigLabel">
                  Project Report Name
                </label>
                <input
                  id="config-report-name"
                  type="text"
                  value={activeSettings.displayName || ''}
                  onChange={e => project && updateProjectConfig(project.id, { displayName: e.target.value })}
                  placeholder="CUSTOM DISPLAY TITLE"
                  disabled={!project}
                  className="paConfigControl"
                />
              </div>

              {!kjx && (
                <div className="paConfigSecurityBox">
                  <h4 className="paConfigSubheading">Project Security</h4>
                  <label htmlFor="config-project-password" className="nbLabel paConfigLabel">
                    Project Password (Optional)
                  </label>
                  <div className="paConfigSecurityStatus">
                    {project?.conf.passwordSet ? (
                      <Lock size={14} aria-hidden="true" />
                    ) : (
                      <CheckCircle size={14} aria-hidden="true" />
                    )}
                    <span>{project?.conf.passwordSet ? 'Set' : 'Not set'}</span>
                  </div>
                  <input
                    id="config-project-password"
                    type="password"
                    autoComplete="new-password"
                    value={passwordDraft}
                    onChange={event => setPasswordDraft(event.target.value)}
                    onKeyDown={event => {
                      if (event.key === 'Enter') {
                        event.preventDefault();
                        void savePassword();
                      }
                    }}
                    placeholder={
                      project?.conf.passwordSet ? 'Enter a new password to change it' : 'Enter a project password'
                    }
                    disabled={!project || !isAdmin || passwordBusy}
                    className="paConfigControl"
                  />
                  <div className="paConfigSecurityActions">
                    <button
                      type="button"
                      onClick={() => void savePassword()}
                      disabled={!project || !isAdmin || passwordBusy || !passwordDraft.trim()}
                      className="nbButton nbButton--primary"
                    >
                      {passwordBusy ? 'Saving…' : project?.conf.passwordSet ? 'Change Password' : 'Set Password'}
                    </button>
                    <button
                      type="button"
                      onClick={() => void savePassword(true)}
                      disabled={!project?.conf.passwordSet || !isAdmin || passwordBusy}
                      className="nbButton"
                    >
                      Clear Password
                    </button>
                  </div>
                  <p role="status" className="paConfigNotice">
                    {passwordNotice}
                  </p>
                  <p className="paConfigHelpText">
                    Administrators only; saved immediately. The password is never shown again and is not included in
                    local backups. Changing or clearing it ends existing unlock sessions right away.
                  </p>
                </div>
              )}

              <div className="paConfigDivider" />

              <div className="paConfigFieldStack">
                <div className="paConfigSyncRow">
                  <span className="nbLabel paConfigLabel paConfigSyncLabel">
                    <Clock size={11} aria-hidden="true" /> Auto-Sync Interval
                  </span>
                  <span className="nbTag nbTag--accent">15 min</span>
                </div>
                <p className="paConfigHelpText">
                  Fixed 15-minute autosave while editing; only pending changes are sent. Save Now remains available.
                </p>
              </div>
            </div>
          </div>
        </section>

        {/* 2. Team Roster */}
        <section className="nbCard paConfigCard paConfigCard--roster nbRise" style={riseIndex(1)}>
          <div className="paConfigCardHead">
            <div className="paConfigCardTitleGroup">
              <span className="paConfigCardIcon" aria-hidden="true">
                <Users size={15} />
              </span>
              <h2 className="paConfigCardHeading">Team Roster</h2>
            </div>
            <span className="nbTag nbTag--muted">{roster.length}</span>
          </div>

          <div className="paConfigCardBody">
            {!kjx && (
              <div className="paConfigInputRow">
                <input
                  type="text"
                  aria-label="New reviewer name"
                  value={newReviewer}
                  onChange={event => setNewReviewer(event.target.value)}
                  placeholder="New Reviewer Name"
                  className="paConfigControl"
                />
                <button
                  type="button"
                  aria-label="Add reviewer"
                  disabled={!canSetupTeam || !newReviewer.trim()}
                  onClick={() => addItem('reviewers', newReviewer, setNewReviewer)}
                  className="nbButton nbButton--primary paConfigAddBtn"
                >
                  <Plus size={14} aria-hidden="true" />
                </button>
              </div>
            )}
            <TeamRosterPicker
              projectId={activeProjectId || undefined}
              selected={roster}
              directory={kjx}
              disabled={!canSetupTeam}
              onAdd={addDirectoryReviewer}
              onRemove={removeRosterMember}
            />
          </div>
        </section>

        {/* 3. Default Leads */}
        <section className="nbCard paConfigCard nbRise" style={riseIndex(2)}>
          <div className="paConfigCardHead">
            <div className="paConfigCardTitleGroup">
              <span className="paConfigCardIcon paConfigCardIcon--info" aria-hidden="true">
                <UserCheck size={15} />
              </span>
              <h2 className="paConfigCardHeading">Default Leads</h2>
            </div>
            <span className="nbTag nbTag--muted">{activeDisciplines.length}</span>
          </div>

          <div className="paConfigCardBody">
            <div className="tableWrap">
              <table className="paConfigTable" aria-label="Default leads by discipline">
                <thead>
                  <tr>
                    <th scope="col" className="paConfigLeadDiscCol">
                      Discipline
                    </th>
                    <th scope="col">Lead</th>
                  </tr>
                </thead>
                <tbody>
                  {activeDisciplines.map(d => {
                    const stored = (activeSettings.disciplineDefaults || {})[d] || '';
                    const selected = roster.find(
                      person => (kjx ? person.id : person.name) === stored || person.id === stored || person.name === stored
                    );
                    return (
                      <tr key={d}>
                        <th scope="row" className="paConfigLeadDisc">
                          {d}
                        </th>
                        <td>
                          <select
                            aria-label={'Select ' + d + ' lead'}
                            disabled={!canSetupTeam}
                            value={selected ? (kjx ? selected.id : selected.name) : ''}
                            onChange={event => updateDisciplineDefault(d, event.target.value)}
                            className="paConfigControl"
                          >
                            <option value="">Unassigned</option>
                            {roster.map(person => (
                              <option key={person.id} value={kjx ? person.id : person.name}>
                                {person.name}
                              </option>
                            ))}
                          </select>
                        </td>
                      </tr>
                    );
                  })}
                  {!activeDisciplines.length && (
                    <tr>
                      <td colSpan={2} className="paConfigEmptyCell">
                        No Disciplines
                      </td>
                    </tr>
                  )}
                </tbody>
              </table>
            </div>
          </div>
        </section>

        {/* 4. Review Policy (WD) */}
        <section className="nbCard paConfigCard nbRise" style={riseIndex(3)}>
          <div className="paConfigCardHead">
            <div className="paConfigCardTitleGroup">
              <span className="paConfigCardIcon paConfigCardIcon--warn" aria-hidden="true">
                <Clock size={15} />
              </span>
              <h2 className="paConfigCardHeading">Review Policy (WD)</h2>
            </div>
          </div>

          <div className="paConfigCardBody">
            <div className="paConfigFieldStack">
              <label htmlFor="config-round-a" className="nbLabel paConfigLabel">
                Round A Cycle (Working Days)
              </label>
              <div className="paConfigPolicyRow">
                <input
                  id="config-round-a"
                  type="range"
                  min="1"
                  max="30"
                  step="1"
                  value={activeSettings.roundACycle}
                  onChange={e => updatePolicy('roundACycle', parseInt(e.target.value, 10))}
                  className="paConfigRange"
                />
                <span className="paConfigCycleValue">{activeSettings.roundACycle}</span>
              </div>
            </div>

            <div className="paConfigFieldStack">
              <label htmlFor="config-other-rounds" className="nbLabel paConfigLabel">
                Subsequent Rounds Cycle
              </label>
              <div className="paConfigPolicyRow">
                <input
                  id="config-other-rounds"
                  type="range"
                  min="1"
                  max="21"
                  step="1"
                  value={activeSettings.otherRoundsCycle}
                  onChange={e => updatePolicy('otherRoundsCycle', parseInt(e.target.value, 10))}
                  className="paConfigRange"
                />
                <span className="paConfigCycleValue">{activeSettings.otherRoundsCycle}</span>
              </div>
            </div>

            <div className="paConfigCallout">
              <Info size={14} className="paConfigCalloutIcon" aria-hidden="true" />
              <span>Deadlines exclude weekends and configured public holidays.</span>
            </div>
          </div>
        </section>

        {/* 5. Public Holidays */}
        <section className="nbCard paConfigCard nbRise" style={riseIndex(4)}>
          <div className="paConfigCardHead">
            <div className="paConfigCardTitleGroup">
              <span className="paConfigCardIcon paConfigCardIcon--danger" aria-hidden="true">
                <CalendarDays size={15} />
              </span>
              <h2 className="paConfigCardHeading">Public Holidays</h2>
            </div>
            <span className="nbTag nbTag--muted">{(activeSettings.holidays || []).length}</span>
          </div>

          <div className="paConfigCardBody">
            <div className="paConfigInputRow">
              <input
                aria-label="New public holiday"
                type="date"
                value={newHoliday}
                onChange={e => setNewHoliday(e.target.value)}
                className="paConfigControl"
              />
              <button
                type="button"
                aria-label="Add holiday"
                onClick={() => addItem('holidays', newHoliday, setNewHoliday)}
                className="nbButton nbButton--primary paConfigAddBtn"
              >
                <Plus size={14} aria-hidden="true" />
              </button>
            </div>

            <div className="paConfigHolidayList">
              {[...(activeSettings.holidays || [])].sort().map(h => (
                <div key={h} className="paConfigHolidayItem">
                  <span className="paConfigHolidayDate">{format(new Date(h), 'yyyy-MM-dd')}</span>
                  <button
                    type="button"
                    aria-label={`Remove holiday ${h}`}
                    onClick={() => removeItem('holidays', h)}
                    className="paConfigIconDanger"
                  >
                    <Trash2 size={13} aria-hidden="true" />
                  </button>
                </div>
              ))}
              {(activeSettings.holidays || []).length === 0 && (
                <div className="paConfigEmptyBox">No Holidays Logged</div>
              )}
            </div>
          </div>
        </section>

        {/* 6. Platform Health */}
        <section className="nbCard paConfigCard nbRise" style={riseIndex(5)}>
          <div className="paConfigCardHead">
            <div className="paConfigCardTitleGroup">
              <span className="paConfigCardIcon paConfigCardIcon--success" aria-hidden="true">
                <HeartPulse size={15} />
              </span>
              <h2 className="paConfigCardHeading">Platform Health</h2>
            </div>
            <span className="nbTag nbTag--accent">{healthStats.score}/4</span>
          </div>

          <div className="paConfigCardBody">
            <div className="paConfigHealthList">
              <HealthItem
                label="Team Roster"
                active={healthStats.roster}
                subText={`${activeSettings.reviewers.length} Reviewers Loaded`}
              />
              <HealthItem
                label="Discipline Defaults"
                active={healthStats.coverage}
                subText={healthStats.coverage ? 'Full Assignment Coverage' : 'Missing Default Leads'}
              />
              <HealthItem
                label="Project Protection"
                active={kjx || healthStats.security}
                subText={
                  kjx
                    ? 'Team membership enforced'
                    : healthStats.security
                      ? 'Secure Access Enabled'
                      : 'Public Access Mode'
                }
              />
              <HealthItem
                label="Holiday Policy"
                active={healthStats.holidays}
                subText={
                  healthStats.holidays ? `${activeSettings.holidays.length} Dates Configured` : 'Using Standard Calendar'
                }
              />
            </div>

            <div className="paConfigScoreWrap">
              <span className="nbLabel paConfigLabel">Config Integrity Score</span>
              <div className="paConfigScoreBar">
                {[1, 2, 3, 4].map(i => (
                  <div key={i} className={`paConfigScoreSegment${i <= healthStats.score ? ' isFilled' : ''}`} />
                ))}
              </div>
            </div>
          </div>
        </section>

        {/* 7. Project Summary & Ship Milestones */}
        <section className="nbCard paConfigCard paConfigCard--wide nbRise" style={riseIndex(6)}>
          <div className="paConfigCardHead">
            <div className="paConfigCardTitleGroup">
              <span className="paConfigCardIcon paConfigCardIcon--info" aria-hidden="true">
                <Calendar size={15} />
              </span>
              <h2 className="paConfigCardHeading">Project Summary &amp; Ship Milestones</h2>
            </div>
            <span className="nbTag nbTag--muted">{(project?.conf?.projectSummary?.ships || []).length} ships</span>
          </div>

          <div className="paConfigCardBody">
            <div className="paConfigMilestoneMeta">
              <div className="paConfigMilestoneField">
                <label htmlFor="config-ship-owner" className="nbLabel paConfigLabel">
                  Ship Owner
                </label>
                <input
                  id="config-ship-owner"
                  type="text"
                  value={project?.conf?.projectSummary?.shipOwner || ''}
                  onChange={e =>
                    project &&
                    updateProjectConfig(project.id, {
                      projectSummary: {
                        ...project.conf.projectSummary,
                        ships: project.conf.projectSummary?.ships || [],
                        shipOwner: e.target.value,
                      },
                    })
                  }
                  placeholder="e.g. COSCO SHIPPING"
                  disabled={!project}
                  className="paConfigControl"
                />
              </div>
              <div className="paConfigMilestoneField">
                <label htmlFor="config-milestone-update" className="nbLabel paConfigLabel">
                  Milestone Update
                </label>
                <input
                  id="config-milestone-update"
                  type="date"
                  value={project?.conf?.projectSummary?.milestoneUpdateDate || ''}
                  onChange={e =>
                    project &&
                    updateProjectConfig(project.id, {
                      projectSummary: {
                        ...project.conf.projectSummary,
                        ships: project.conf.projectSummary?.ships || [],
                        milestoneUpdateDate: e.target.value,
                      },
                    })
                  }
                  disabled={!project}
                  className="paConfigControl"
                />
              </div>
            </div>

            <div className="tableWrap">
              <table className="paConfigShipTable">
                <thead>
                  <tr>
                    <th>Hull No.</th>
                    <th>Steel Cutting</th>
                    <th>Keel Laying</th>
                    <th>Launching</th>
                    <th>Delivery</th>
                    <th>Contract Delivery</th>
                    <th className="paConfigShipActionCol" aria-label="Actions" />
                  </tr>
                </thead>
                <tbody>
                  {(project?.conf?.projectSummary?.ships || []).map((ship, idx) => (
                    <tr key={idx}>
                      <td>
                        <input
                          aria-label={'Ship ' + (idx + 1) + ' hull number'}
                          type="text"
                          value={ship.hullNumber}
                          placeholder="H1234"
                          onChange={e => {
                            if (!project) return;
                            const ships = [...(project.conf.projectSummary?.ships || [])];
                            ships[idx] = { ...ships[idx], hullNumber: e.target.value };
                            updateProjectConfig(project.id, {
                              projectSummary: { ...project.conf.projectSummary, ships },
                            });
                          }}
                          className="paConfigControl"
                        />
                      </td>
                      {(['steelCutting', 'keelLaying', 'launching', 'delivery', 'contractDelivery'] as const).map(
                        field => (
                          <td key={field}>
                            <input
                              aria-label={'Ship ' + (idx + 1) + ' ' + field}
                              type="date"
                              value={ship[field] || ''}
                              onChange={e => {
                                if (!project) return;
                                const ships = [...(project.conf.projectSummary?.ships || [])];
                                ships[idx] = { ...ships[idx], [field]: e.target.value };
                                updateProjectConfig(project.id, {
                                  projectSummary: { ...project.conf.projectSummary, ships },
                                });
                              }}
                              className="paConfigControl"
                            />
                          </td>
                        )
                      )}
                      <td className="paConfigShipActionCol">
                        <button
                          type="button"
                          aria-label={`Remove ship ${idx + 1}`}
                          onClick={() => {
                            if (!project) return;
                            const ships = (project.conf.projectSummary?.ships || []).filter((_, i) => i !== idx);
                            updateProjectConfig(project.id, {
                              projectSummary: { ...project.conf.projectSummary, ships },
                            });
                          }}
                          className="paConfigIconDanger"
                        >
                          <Trash2 size={13} aria-hidden="true" />
                        </button>
                      </td>
                    </tr>
                  ))}
                  {(project?.conf?.projectSummary?.ships || []).length === 0 && (
                    <tr>
                      <td colSpan={7} className="paConfigEmptyCell">
                        No ships configured
                      </td>
                    </tr>
                  )}
                </tbody>
              </table>
            </div>

            <div className="paConfigAddShipRow">
              <button
                type="button"
                onClick={() => {
                  if (!project) return;
                  const ships = [...(project.conf.projectSummary?.ships || []), { hullNumber: '' }];
                  updateProjectConfig(project.id, {
                    projectSummary: { ...project.conf.projectSummary, ships },
                  });
                }}
                disabled={!project}
                className="nbButton nbButton--primary"
              >
                <Plus size={13} aria-hidden="true" /> Add Ship
              </button>
            </div>
          </div>
        </section>
      </div>
    </div>
  );
};

const HealthItem = ({ label, active, subText }: { label: string; active: boolean; subText: string }) => (
  <div className="paConfigHealthItem">
    <div className={`paConfigHealthIcon${active ? ' isActive' : ''}`} aria-hidden="true">
      {active ? <CheckCircle size={15} /> : <Activity size={15} />}
    </div>
    <div className="paConfigHealthText">
      <span className={`paConfigHealthTitle${active ? ' isActive' : ''}`}>{label}</span>
      <span className="paConfigHealthSub">{subText}</span>
    </div>
  </div>
);
