// Per-tab memory of each page's filters, so switching tabs (which unmounts the page) or reloading keeps them.
const PREFIX = 'pahub.view.';
export function recallView<T>(key: string, fallback: T): T {
  try { const raw = sessionStorage.getItem(PREFIX + key); return raw ? { ...fallback, ...JSON.parse(raw) } : fallback; }
  catch { return fallback; }
}
export function rememberView(key: string, value: unknown) {
  try { sessionStorage.setItem(PREFIX + key, JSON.stringify(value)); } catch { /* storage blocked: filters just reset */ }
}
