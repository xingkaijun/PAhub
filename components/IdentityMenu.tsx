import React, { useEffect, useId, useLayoutEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { ChevronDown, KeyRound, LayoutGrid, LogOut } from 'lucide-react';
import { useStore } from '../store';

// The header uses overflow-hidden for its backdrop, so the Account menu is rendered in a portal with
// fixed positioning anchored to the button; otherwise the header clips it.
export function IdentityMenu() {
  const session = useStore(state => state.session);
  const [open, setOpen] = useState(false);
  const [pos, setPos] = useState<{ top: number; right: number } | null>(null);
  const buttonRef = useRef<HTMLButtonElement>(null);
  const menuRef = useRef<HTMLDivElement>(null);
  const menuId = useId();

  const place = () => {
    const rect = buttonRef.current?.getBoundingClientRect();
    if (rect) setPos(old => {
      const top = rect.bottom + 8, right = Math.max(8, window.innerWidth - rect.right);
      return old?.top === top && old.right === right ? old : { top, right };
    });
  };
  const close = (restoreFocus = false) => {
    setOpen(false);
    setPos(null);
    if (restoreFocus) buttonRef.current?.focus();
  };

  useLayoutEffect(() => { if (open) place(); }, [open]);
  const menuVisible = open && pos !== null;
  useLayoutEffect(() => {
    if (menuVisible) menuRef.current?.querySelector<HTMLElement>('[role="menuitem"]')?.focus();
  }, [menuVisible]);

  useEffect(() => {
    if (!open) return;
    const onPointer = (event: PointerEvent) => {
      const target = event.target as Node;
      if (!menuRef.current?.contains(target) && !buttonRef.current?.contains(target)) close();
    };
    window.addEventListener('pointerdown', onPointer);
    window.addEventListener('resize', place);
    window.addEventListener('scroll', place, true);
    return () => {
      window.removeEventListener('pointerdown', onPointer);
      window.removeEventListener('resize', place);
      window.removeEventListener('scroll', place, true);
    };
  }, [open]);

  if (session?.mode !== 'kjx' || !session.user || !session.auth) return null;
  const { name, role } = session.user;
  const initials = name.trim().split(/\s+/u).filter(Boolean).slice(0, 2)
    .map(word => Array.from(word)[0]).join('').toLocaleUpperCase() || '•';
  return <div className="paIdentity">
    <button ref={buttonRef} type="button" className="paIdentityBtn" aria-haspopup="menu" aria-expanded={open}
      aria-controls={menuVisible ? menuId : undefined} aria-label={`Account: ${name} · ${role}`}
      title={`${name} · ${role}`} onClick={() => open ? close() : setOpen(true)}
      onKeyDown={event => {
        if (event.key === 'ArrowDown') {
          event.preventDefault();
          setOpen(true);
        }
      }}>
      <span className="paIdentityAvatar" aria-hidden="true">{initials}</span>
      <span className="paIdentityText">
        <span className="paIdentityName">{name}</span>
        <span className="paIdentityRole">{role}</span>
      </span>
      <ChevronDown size={13} strokeWidth={2.3} className="paIdentityChevron" aria-hidden="true" />
    </button>
    {open && pos && createPortal(
      <div ref={menuRef} id={menuId} role="menu" aria-label="Account actions" style={{ top: pos.top, right: pos.right }} className="paIdentityMenu"
        onKeyDown={event => {
          if (event.key === 'Escape' || event.key === 'Tab') {
            if (event.key === 'Escape') {
              event.preventDefault();
              event.stopPropagation();
            }
            close(true);
            return;
          }
          if (!['ArrowDown', 'ArrowUp', 'Home', 'End'].includes(event.key)) return;
          event.preventDefault();
          const items = Array.from((menuRef.current as HTMLDivElement | null)?.querySelectorAll<HTMLElement>('[role="menuitem"]') ?? []);
          const active = items.indexOf(document.activeElement as HTMLElement);
          const next = event.key === 'Home' ? 0 : event.key === 'End' ? items.length - 1 :
            event.key === 'ArrowDown' ? (active + 1) % items.length : (active - 1 + items.length) % items.length;
          items[next]?.focus();
        }}>
        <div className="paIdentityMenuCaption" aria-hidden="true">
          <strong>{name}</strong><span>{role}</span>
        </div>
        <a role="menuitem" tabIndex={-1} className="paIdentityMenuItem" href={session.auth.passwordUrl + '?rd=' + encodeURIComponent(window.location.href)}><KeyRound size={15} aria-hidden="true" />Change password</a>
        <a role="menuitem" tabIndex={-1} className="paIdentityMenuItem" href={session.auth.myAppsUrl}><LayoutGrid size={15} aria-hidden="true" />My apps</a>
        <div className="paIdentityMenuDivider" role="separator" />
        <form method="post" action={session.auth.logoutUrl} className="paIdentityMenuForm" role="none">
          <input type="hidden" name="app" value="pahub" /><input type="hidden" name="path" value="/" />
          <button role="menuitem" tabIndex={-1} className="paIdentityMenuItem" type="submit"><LogOut size={15} aria-hidden="true" />Sign out</button>
        </form>
      </div>,
      document.body,
    )}
  </div>;
}

export function AuthNotice() {
  const [message, setMessage] = useState('');
  useEffect(() => {
    const listener = (event: Event) => setMessage(String((event as CustomEvent).detail || ''));
    window.addEventListener('pahub:auth-notice', listener);
    return () => window.removeEventListener('pahub:auth-notice', listener);
  }, []);
  return message ? <div role="alert" className="paAuthNotice">
    <span className="paAuthNoticeText">{message}</span>
    <button type="button" className="paAuthNoticeClose" onClick={() => setMessage('')} aria-label="Dismiss">×</button>
  </div> : null;
}
