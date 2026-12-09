import type { DatabaseSync } from 'node:sqlite';

// Register compensation and notification on the outermost project write,
// not an inner per-drawing SQLite savepoint.
export type CommitHooks = { onRollback(fn: () => void): void; afterCommit(fn: () => void): void };
export function afterCommit(hooks: CommitHooks | undefined, fn: () => void) {
  if (hooks) hooks.afterCommit(fn); else fn();
}
export function coordinatedTransaction<T>(db: DatabaseSync, name: string, work: (hooks: CommitHooks) => T): T {
  const undo: (() => void)[] = [], notify: (() => void)[] = [];
  const hooks: CommitHooks = { onRollback: fn => undo.push(fn), afterCommit: fn => notify.push(fn) };
  db.exec('SAVEPOINT ' + name);
  let result: T;
  try { result = work(hooks); db.exec('RELEASE ' + name); }
  catch (error) {
    const failures: unknown[] = [];
    try { db.exec('ROLLBACK TO ' + name + '; RELEASE ' + name); } catch (e) { failures.push(e); }
    for (const fn of undo.reverse()) try { fn(); } catch (e) { failures.push(e); }
    if (failures.length) {
      console.error('Project write rollback could not fully restore data', error, ...failures);
      throw new Error('Project write rollback could not fully restore data; inspect server logs', { cause: error });
    }
    throw error;
  }
  for (const fn of notify) {
    // A broken subscriber or retention process must not turn a committed save into a 500.
    try { fn(); } catch (e) { console.warn('Project write post-commit task failed', e); }
  }
  return result;
}
