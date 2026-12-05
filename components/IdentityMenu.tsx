import React, { useEffect, useLayoutEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { ChevronDown } from 'lucide-react';
import { useStore } from '../store';

// The header uses overflow-hidden for its backdrop, so the Account menu is rendered in a portal with
// fixed positioning anchored to the button; otherwise the header clips it.
export function IdentityMenu() {
  const session = useStore(state => state.session);
  const [open, setOpen] = useState(false);
  const [pos, setPos] = useState<{ top: number; right: number } | null>(null);
  const buttonRef = useRef<HTMLButtonElement>(null);
  const menuRef = useRef<HTMLDivElement>(null);

  const place = () => {
    const rect = buttonRef.current?.getBoundingClientRect();
    if (rect) setPos({ top: rect.bottom + 8, right: Math.max(8, window.innerWidth - rect.right) });
  };

  useLayoutEffect(() => { if (open) place(); }, [open]);

  useEffect(() => {
    if (!open) return;
    const onPointer = (event: MouseEvent) => {
      const target = event.target as Node;
      if (menuRef.current?.contains(target) || buttonRef.current?.contains(target)) return;
      setOpen(false);
    };
    const onKey = (event: KeyboardEvent) => { if (event.key === 'Escape') { setOpen(false); buttonRef.current?.focus(); } };
    window.addEventListener('mousedown', onPointer);
    window.addEventListener('keydown', onKey);
    window.addEventListener('resize', place);
    window.addEventListener('scroll', place, true);
    return () => {
      window.removeEventListener('mousedown', onPointer);
      window.removeEventListener('keydown', onKey);
      window.removeEventListener('resize', place);
      window.removeEventListener('scroll', place, true);
    };
  }, [open]);

  if (session?.mode !== 'kjx' || !session.user || !session.auth) return null;
  return <div className="paIdentity">
    <span className="paIdentityName">{session.user.name} <span className="paIdentityRole">{session.user.role}</span></span>
    <button ref={buttonRef} type="button" className="pill topbarAction paIdentityBtn" aria-haspopup="menu" aria-expanded={open} onClick={() => setOpen(value => !value)}>
      <span className="pillLabel">Account</span>
      <ChevronDown size={14} strokeWidth={2.5} className={open ? 'pillIcon paIdentityChevron isOpen' : 'pillIcon paIdentityChevron'} aria-hidden="true" />
    </button>
    {open && pos && createPortal(
      <div ref={menuRef} role="menu" style={{ position: 'fixed', top: pos.top, right: pos.right }} className="paIdentityMenu">
        <a role="menuitem" className="paIdentityMenuItem" href={session.auth.passwordUrl + '?rd=' + encodeURIComponent(window.location.href)}>Change password</a>
        <a role="menuitem" className="paIdentityMenuItem" href={session.auth.myAppsUrl}>My apps</a>
        <form method="post" action={session.auth.logoutUrl} className="paIdentityMenuForm">
          <input type="hidden" name="app" value="pahub" /><input type="hidden" name="path" value="/" />
          <button role="menuitem" className="paIdentityMenuItem" type="submit">Sign out</button>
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
