import React, { useLayoutEffect, useRef } from 'react';
import { createPortal } from 'react-dom';

const controls = 'button, input, select, textarea, a[href], [tabindex]';

export function WorkspaceDrawer({ children, className, label, labelledBy, onClose }: {
  children: React.ReactNode;
  className?: string;
  label?: string;
  labelledBy?: string;
  onClose: () => void;
}) {
  const ref = useRef<HTMLElement>(null);
  useLayoutEffect(() => {
    const drawer = ref.current;
    if (!drawer) return;
    const opener = document.activeElement as HTMLElement | null;
    const appRoot = document.getElementById('root');
    const wasInert = appRoot?.inert ?? false;
    if (appRoot) appRoot.inert = true;
    (drawer.querySelector<HTMLElement>('[data-drawer-close]') ?? drawer).focus();
    return () => {
      if (appRoot) appRoot.inert = wasInert;
      opener?.focus();
    };
  }, []);

  return createPortal(
    <div className="nbDrawerBackdrop no-print" onClick={event => {
      if (event.target === event.currentTarget) onClose();
    }}>
      <aside
        ref={ref}
        className={`nbDrawer${className ? ` ${className}` : ''}`}
        role="dialog"
        aria-modal="true"
        aria-label={label}
        aria-labelledby={labelledBy}
        tabIndex={-1}
        onKeyDown={event => {
          if (event.key === 'Escape') {
            event.preventDefault();
            event.stopPropagation();
            onClose();
          }
          if (event.key !== 'Tab') return;
          const drawer: HTMLElement = event.currentTarget;
          const targets = Array.from(drawer.querySelectorAll<HTMLElement>(controls)).filter(element =>
            element.tabIndex >= 0 && !element.matches(':disabled') && element.getClientRects().length > 0,
          );
          const first = targets.at(0), last = targets.at(-1);
          const active = document.activeElement;
          if (!first || !last || active === drawer || (event.shiftKey ? active === first : active === last)) {
            event.preventDefault();
            ((event.shiftKey ? last : first) ?? drawer).focus();
          }
        }}
      >
        {children}
      </aside>
    </div>,
    document.body,
  );
}
