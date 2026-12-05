import React, { useEffect, useId, useRef } from 'react';
import { createPortal } from 'react-dom';
import { X } from 'lucide-react';

/** Native focus trap and Escape handling with the same shell as the comment dialog. */
export function WorkspaceDialog({ title, eyebrow, children, actions, busy, wide, hideCancel, cancelLabel = 'Cancel', onClose }: {
  title: string;
  eyebrow: string;
  children: React.ReactNode;
  actions?: React.ReactNode;
  busy?: boolean;
  wide?: boolean;
  hideCancel?: boolean;
  cancelLabel?: string;
  onClose: () => void;
}) {
  const dialog = useRef<HTMLDialogElement>(null);
  const titleId = useId();
  useEffect(() => {
    const element = dialog.current;
    const opener = document.activeElement as HTMLElement | null;
    if (element && !element.open) {
      element.showModal();
    }
    return () => {
      if (element?.open) element.close();
      opener?.focus?.();
    };
  }, []);
  return createPortal(
    <dialog
      ref={dialog}
      className={`nbModal nbNativeDialog${wide ? ' nbNativeDialog--wide' : ''}`}
      aria-labelledby={titleId}
      onCancel={event => {
        event.preventDefault();
        event.stopPropagation();
        if (!busy) onClose();
      }}
      onMouseDown={event => {
        if (event.target === dialog.current && !busy) {
          onClose();
        }
      }}
    >
      <div className="nbNativeDialogShell">
        <header className="nbModalHeader">
          <div className="nbFlow nbWrap">
            <span className="nbLabel">{eyebrow}</span>
            <h2 id={titleId} className="nbModalTitle">{title}</h2>
          </div>
          <button
            type="button"
            className="nbIconButton nbIconButton--ghost"
            onClick={onClose}
            disabled={busy}
            aria-label="Close dialog"
          >
            <X size={16} aria-hidden="true" />
          </button>
        </header>
        <div className="nbModalBody nbFlow nbWrap">{children}</div>
        {(actions || !hideCancel) ? (
          <footer className="nbModalFooter">
            {!hideCancel ? (
              <button type="button" className="nbButton" onClick={onClose} disabled={busy}>{cancelLabel}</button>
            ) : null}
            <div className="nbModalFooterSpacer" />
            {actions}
          </footer>
        ) : null}
      </div>
    </dialog>,
    document.body
  );
}
