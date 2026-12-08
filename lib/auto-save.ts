// Normal saves follow a fixed cadence; retry backoff lives in save-control.ts.
export const AUTOSAVE_INTERVAL_MS = 15 * 60 * 1000;
export function startAutosave(save: () => void, next: (at: number) => void, now = Date.now, schedule: typeof setInterval = setInterval, cancel: typeof clearInterval = clearInterval) {
  let deadline = now() + AUTOSAVE_INTERVAL_MS;
  next(deadline);
  const timer = schedule(() => { deadline += AUTOSAVE_INTERVAL_MS; if (deadline <= now()) deadline = now() + AUTOSAVE_INTERVAL_MS; next(deadline); save(); }, AUTOSAVE_INTERVAL_MS);
  return () => { cancel(timer); next(0); };
}

/** Edits save this long after the last change, so others see them within seconds and conflicts stay rare. */
export const EDIT_SAVE_DELAY_MS = 4000;
export function debounceEditSave(save: () => void, delay = EDIT_SAVE_DELAY_MS, schedule: typeof setTimeout = setTimeout, cancel: typeof clearTimeout = clearTimeout) {
  let timer: ReturnType<typeof setTimeout> | undefined;
  return {
    touch() { if (timer !== undefined) cancel(timer); timer = schedule(() => { timer = undefined; save(); }, delay); },
    stop() { if (timer !== undefined) cancel(timer); timer = undefined; },
  };
}
