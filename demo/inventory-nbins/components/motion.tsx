import React, { useEffect, useLayoutEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { formatCountValue, parseCountValue } from "../count-value";

/** True when the OS asks for reduced motion (or matchMedia is unavailable). */
export function prefersReducedMotion(): boolean {
  if (typeof window === "undefined" || typeof window.matchMedia !== "function") return true;
  return window.matchMedia("(prefers-reduced-motion: reduce)").matches;
}

/**
 * iOS Safari only applies :active styles when the page has a touchstart
 * listener. One passive no-op listener turns the CSS press states on.
 */
export function enableTouchActiveStates(): void {
  if (typeof document === "undefined") return;
  document.addEventListener("touchstart", () => undefined, { passive: true });
}

/** Style object carrying the stagger index for `.nbRise`. */
export function riseIndex(i: number): React.CSSProperties {
  return { ["--i" as string]: i } as React.CSSProperties;
}

/**
 * Counts from the previous value (0 on first show) to `value`.
 * Works with plain numbers and strings like "07" or "87.3%".
 * The final text is always in data-value, so print and screen readers get the
 * real number even mid-animation.
 */
export function CountUp({ value, duration = 900, minDigits = 0, className }: { value: string | number; duration?: number; minDigits?: number; className?: string }) {
  const finalText = String(value);
  const parsed = parseCountValue(finalText, minDigits);
  const fromRef = useRef(0);
  const [shown, setShown] = useState(() => (parsed && !prefersReducedMotion() ? formatCountValue(parsed, 0) : finalText));

  useEffect(() => {
    const p = parseCountValue(finalText, minDigits);
    if (!p || prefersReducedMotion() || typeof window.requestAnimationFrame !== "function") {
      setShown(finalText);
      if (p) fromRef.current = p.value;
      return;
    }
    const from = fromRef.current;
    const to = p.value;
    if (from === to) {
      setShown(finalText);
      return;
    }
    let raf = 0;
    const start = performance.now();
    const tick = (now: number) => {
      const t = Math.min(1, (now - start) / duration);
      const eased = 1 - Math.pow(1 - t, 3);
      if (t >= 1) {
        setShown(finalText);
        fromRef.current = to;
        return;
      }
      const current = from + (to - from) * eased;
      fromRef.current = current;
      setShown(formatCountValue(p, current));
      raf = window.requestAnimationFrame(tick);
    };
    raf = window.requestAnimationFrame(tick);
    return () => window.cancelAnimationFrame(raf);
  }, [finalText, duration, minDigits]);

  return (
    <span className={`nbCountUp${className ? ` ${className}` : ""}`} data-value={finalText} aria-label={finalText}>
      <span aria-hidden="true">{shown}</span>
    </span>
  );
}

/**
 * Height animation for content that is only rendered while open:
 * mounts on open, animates grid rows 0fr -> 1fr, and unmounts after closing.
 */
export function SmoothExpand({ open, children, className }: { open: boolean; children: React.ReactNode; className?: string }) {
  const [mounted, setMounted] = useState(open);
  const [visible, setVisible] = useState(open);
  const [settled, setSettled] = useState(open);

  useLayoutEffect(() => {
    if (open) {
      setMounted(true);
      if (prefersReducedMotion() || typeof window.requestAnimationFrame !== "function") {
        setVisible(true);
        setSettled(true);
        return;
      }
      setSettled(false);
      const raf = window.requestAnimationFrame(() => window.requestAnimationFrame(() => setVisible(true)));
      const done = window.setTimeout(() => setSettled(true), 460);
      return () => {
        window.cancelAnimationFrame(raf);
        window.clearTimeout(done);
      };
    }
    setSettled(false);
    setVisible(false);
    if (prefersReducedMotion()) {
      setMounted(false);
      return;
    }
    const t = window.setTimeout(() => setMounted(false), 440);
    return () => window.clearTimeout(t);
  }, [open]);

  if (!mounted) return null;
  return (
    <div className={`nbExpand${visible ? " isOpen" : ""}${settled ? " isSettled" : ""}${className ? ` ${className}` : ""}`}>
      <div className="nbExpandInner">{children}</div>
    </div>
  );
}

/** Full text of a clamped table cell, as a small card. Closes on Esc or backdrop. */
export function FullTextCard({ title, status, text, meta, onClose, children }: { title: string; status?: "open" | "closed"; text: string; meta?: string; onClose: () => void; children?: React.ReactNode }) {
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") onClose();
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [onClose]);

  return createPortal(
    <div className="nbFullTextBackdrop" onClick={onClose}>
      <div className="nbFullText nbCard" role="dialog" aria-modal="true" aria-label={title} onClick={(e) => e.stopPropagation()}>
        <div className="nbFullTextHead">
          <div className="nbFullTextTitleGroup">
            <span className="eyebrow">{title}</span>
            {status ? (
              <span className={`statusBadge statusBadge--${status}`}>{status === "open" ? "Open" : "Closed"}</span>
            ) : null}
          </div>
          <button type="button" className="nbFullTextClose" onClick={onClose}>Close</button>
        </div>
        <p className={`nbFullTextBody${status === "closed" ? " isClosed" : ""}`}>{text}</p>
        {meta ? <div className="nbFullTextMeta">{meta}</div> : null}
        {children}
      </div>
    </div>,
    document.body
  );
}

/**
 * Plays the "open the drawing sheet" hand-off from a card's rectangle to the
 * full screen, then calls onDone. Falls back to calling onDone at once.
 */
export function LaunchOverlay({ rect, title, code, onDone }: { rect: DOMRect; title: string; code: string; onDone: () => void }) {
  const ref = useRef<HTMLDivElement | null>(null);
  const doneRef = useRef(onDone);
  doneRef.current = onDone;

  useEffect(() => {
    const el = ref.current;
    let finished = false;
    const finish = () => {
      if (finished) return;
      finished = true;
      doneRef.current();
    };
    if (!el || typeof el.animate !== "function") {
      finish();
      return;
    }
    const vw = window.innerWidth;
    const vh = window.innerHeight;
    const from = `inset(${rect.top}px ${vw - rect.right}px ${vh - rect.bottom}px ${rect.left}px round 14px)`;
    const to = "inset(0px 0px 0px 0px round 0px)";
    const anim = prefersReducedMotion()
      ? el.animate([{ opacity: 0 }, { opacity: 1 }], { duration: 160, fill: "both" })
      : el.animate([{ clipPath: from }, { clipPath: to }], { duration: 560, easing: "cubic-bezier(.7,0,.2,1)", fill: "both" });
    // Hold the sheet briefly so the title registers, then hand off.
    anim.onfinish = () => window.setTimeout(finish, prefersReducedMotion() ? 0 : 260);
    const safety = window.setTimeout(finish, 1600);
    return () => {
      window.clearTimeout(safety);
      anim.cancel();
    };
  }, [rect]);

  return createPortal(
    <div ref={ref} className="nbLaunch" aria-hidden="true">
      <p className="k in">Entering workspace</p>
      <p className="t in">{title}</p>
      <p className="c in">{code}</p>
      <span className="b" />
    </div>,
    document.body
  );
}
