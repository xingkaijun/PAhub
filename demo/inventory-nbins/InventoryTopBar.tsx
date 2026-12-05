import React, { useEffect, useLayoutEffect, useRef, useState } from 'react';
import {
  BookOpen,
  Calendar,
  ChevronDown,
  ClipboardCheck,
  FileStack,
  Lock,
  MessageSquare,
  Settings,
  TrendingUp,
  Unlock,
} from 'lucide-react';
import pgLogo from './assets/pg-logo.jpg';
import { decideCapsuleCompact } from './capsule-collapse';
import { useToast } from './components/Toast';
import type { DemoProject } from './mockData';

interface InventoryTopBarProps {
  projects: DemoProject[];
  activeProject: DemoProject;
  onSelectProject: (projectId: string) => void;
  isEditMode: boolean;
  onToggleEditMode: () => void;
}

const NAV_ITEMS = [
  { id: 'inventory', label: 'Inventory', icon: FileStack, active: true },
  { id: 'activity', label: 'Activity', icon: TrendingUp, active: false },
  { id: 'log', label: 'Log', icon: Calendar, active: false },
  { id: 'tracker', label: 'Tracker', icon: ClipboardCheck, active: false },
  { id: 'comments', label: 'Comments', icon: MessageSquare, active: false },
  { id: 'config', label: 'Config', icon: Settings, active: false },
  { id: 'guide', label: 'Guide', icon: BookOpen, active: false },
] as const;

export function InventoryTopBar({
  projects,
  activeProject,
  onSelectProject,
  isEditMode,
  onToggleEditMode,
}: InventoryTopBarProps) {
  const toast = useToast();
  const [projectMenuOpen, setProjectMenuOpen] = useState(false);
  const projectWrapRef = useRef<HTMLDivElement>(null);
  const slotRef = useRef<HTMLDivElement>(null);
  const measureRef = useRef<HTMLDivElement>(null);
  const [compact, setCompact] = useState(false);

  useEffect(() => {
    if (!projectMenuOpen) return;
    const handleOutside = (event: PointerEvent) => {
      if (!projectWrapRef.current?.contains(event.target as Node)) {
        setProjectMenuOpen(false);
      }
    };
    const handleEsc = (event: KeyboardEvent) => {
      if (event.key === 'Escape') setProjectMenuOpen(false);
    };
    document.addEventListener('pointerdown', handleOutside);
    document.addEventListener('keydown', handleEsc);
    return () => {
      document.removeEventListener('pointerdown', handleOutside);
      document.removeEventListener('keydown', handleEsc);
    };
  }, [projectMenuOpen]);

  useLayoutEffect(() => {
    const slot = slotRef.current;
    const measure = measureRef.current;
    if (!slot || !measure) return;

    const recompute = () => {
      const available = slot.clientWidth;
      const fullWidth = measure.scrollWidth;
      setCompact((prev) => decideCapsuleCompact(prev, available, fullWidth));
    };

    recompute();
    const ro = new ResizeObserver(recompute);
    ro.observe(slot);
    ro.observe(measure);
    return () => ro.disconnect();
  }, [isEditMode]);

  const handleOtherTabClick = (label: string) => {
    toast.info(`"${label}" is previewed in navigation; this standalone demo focuses on the Inventory workbench.`);
  };

  const renderPills = (isMeasure: boolean) => (
    <>
      <nav className="navPills topbarPrimaryNav" aria-label={isMeasure ? undefined : 'Primary navigation'}>
        {NAV_ITEMS.map((item) => {
          const Icon = item.icon;
          const lockedConfig = item.id === 'config' && !isEditMode;
          return (
            <button
              key={item.id}
              type="button"
              className={`pill${item.active ? ' active' : ''}`}
              data-tooltip={item.label}
              aria-current={item.active ? 'page' : undefined}
              disabled={lockedConfig}
              style={{
                border: 0,
                background: item.active ? undefined : 'transparent',
                cursor: lockedConfig ? 'not-allowed' : 'pointer',
                opacity: lockedConfig ? 0.5 : 1,
              }}
              onClick={item.active ? undefined : () => handleOtherTabClick(item.label)}
            >
              {lockedConfig ? (
                <Lock size={14} className="pillIcon" aria-hidden="true" />
              ) : (
                <Icon size={14} className="pillIcon" aria-hidden="true" />
              )}
              <span className="pillLabel">{item.label}</span>
            </button>
          );
        })}
      </nav>
      <nav className="navPills topbarGlobalNav" aria-label={isMeasure ? undefined : 'Session mode'}>
        <button
          type="button"
          className="pill topbarAction"
          data-tooltip={isEditMode ? 'Switch to Reviewer (Read-only)' : 'Switch to Administrator'}
          onClick={onToggleEditMode}
          aria-pressed={isEditMode}
        >
          {isEditMode ? (
            <Unlock size={14} className="pillIcon" aria-hidden="true" />
          ) : (
            <Lock size={14} className="pillIcon" aria-hidden="true" />
          )}
          <span className="pillLabel">{isEditMode ? 'Admin' : 'Reviewer'}</span>
        </button>
      </nav>
    </>
  );

  return (
    <header className="topbar">
      <div className="topbarBrand">
        <a
          href="#top"
          className="topbarBrandLink"
          onClick={(e) => {
            e.preventDefault();
            toast.info('PAhub Plan Approval Platform · nbins-ui Demo');
          }}
        >
          <div className="topbarLogo">
            <img src={pgLogo} alt="PG Logo" />
          </div>
          <div className="topbarBrandText">
            <h1 className="brand">
              PLAN APPROVAL<br />
              <span>PLATFORM</span>
            </h1>
            <p className="eyebrow topbarTagline">Technical Intelligence System</p>
          </div>
        </a>

        <div ref={projectWrapRef} className="topbarProjectWrap">
          <button
            type="button"
            className={`topbarProject topbarProjectBtn${projectMenuOpen ? ' isOpen' : ''}`}
            onClick={() => setProjectMenuOpen((open) => !open)}
            aria-expanded={projectMenuOpen}
            aria-haspopup="listbox"
          >
            <span className="topbarProjectDot" aria-hidden="true" />
            <div className="topbarProjectText">
              <p className="topbarProjectLabel">Active Vessel</p>
              <p className="topbarProjectName">{activeProject.name}</p>
            </div>
            <ChevronDown size={14} className="topbarProjectChev" aria-hidden="true" />
          </button>

          {projectMenuOpen && (
            <div className="topbarProjectMenu" role="listbox" aria-label="Switch vessel project">
              <div className="topbarProjectMenuHead">Switch Vessel Workspace</div>
              <div className="topbarProjectMenuList">
                {projects.map((proj) => {
                  const isActive = proj.id === activeProject.id;
                  return (
                    <button
                      key={proj.id}
                      type="button"
                      role="option"
                      aria-selected={isActive}
                      className={`topbarProjectMenuItem${isActive ? ' isActive' : ''}`}
                      onClick={() => {
                        onSelectProject(proj.id);
                        setProjectMenuOpen(false);
                      }}
                    >
                      <span className="topbarProjectMenuInfo">
                        <span className="topbarProjectMenuCode">
                          {proj.code} · {proj.shipyard}
                        </span>
                        <span className="topbarProjectMenuName">{proj.name}</span>
                      </span>
                      <span className="nbTag nbTag--muted">{proj.drawings.length} dwgs</span>
                    </button>
                  );
                })}
              </div>
              <div className="topbarProjectMenuFoot">
                <button
                  type="button"
                  className="topbarProjectMenuAll"
                  onClick={() => {
                    setProjectMenuOpen(false);
                    toast.info('Project Access Hall is available in the full PAhub workspace.');
                  }}
                >
                  Open Project Access Hall →
                </button>
              </div>
            </div>
          )}
        </div>
      </div>

      <div ref={slotRef} className={`topbarNavSlot${compact ? ' isCompact' : ''}`}>
        {renderPills(false)}
        <div className="topbarMeasureClip" aria-hidden="true">
          <div ref={measureRef} className="topbarMeasure">
            {renderPills(true)}
          </div>
        </div>
      </div>

      <div className="contextChip">
        <span>{isEditMode ? 'Administrator' : 'Reviewer (Read-Only)'}</span>
        <strong>Kevin · Newbuilding</strong>
      </div>
    </header>
  );
}
