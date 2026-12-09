import { writeAudit } from './audit.ts';
import { DatabaseSync } from 'node:sqlite';
import { access, link, mkdir, mkdtemp, readFile, rm } from 'node:fs/promises';
import path from 'node:path';
import { ProjectWriter } from './project-write.ts';
import { PcfStorage } from './pcf-storage.ts';
import { PcfRealtime } from './pcf-realtime.ts';
import { ROOT_DIR, readConfig } from './config.ts';
import { initializeSchema } from './database.ts';
import { normalizeLegacySql, normalizeLegacyExport } from './import-legacy.ts';

type ExportEntry = { project: { id: string; drawings: { id: string }[] }; reviewTracker?: Record<string, unknown> };

function validateExport(value: unknown): asserts value is { projects: ExportEntry[]; projectCount?: number } {
  const data = value as { projects?: ExportEntry[]; projectCount?: number };
  if (!data || !Array.isArray(data.projects)) throw new Error('Expected Worker export { projects: [{ project, reviewTracker }] }');
  if (data.projectCount !== undefined && data.projectCount !== data.projects.length) throw new Error('projectCount mismatch');
  const projectIds = new Set<string>();
  const drawingIds = new Set<string>();
  for (const entry of data.projects) {
    const project = entry?.project;
    if (!project || typeof project.id !== 'string' || !project.id || !Array.isArray(project.drawings)) throw new Error('Invalid project entry');
    if (projectIds.has(project.id)) throw new Error('Duplicate project id: ' + project.id);
    projectIds.add(project.id);
    for (const drawing of project.drawings) {
      if (!drawing || typeof drawing.id !== 'string' || !drawing.id || drawingIds.has(drawing.id)) throw new Error('Invalid or duplicate drawing id');
      drawingIds.add(drawing.id);
    }
    if (entry.reviewTracker !== undefined && (!entry.reviewTracker || typeof entry.reviewTracker !== 'object' || Array.isArray(entry.reviewTracker))) {
      throw new Error('Invalid reviewTracker');
    }
  }
}

export async function importData(source: string, destination: string) {
  const content = (await readFile(source, 'utf8')).replace(/^\uFEFF/, '');
  for (const file of [destination, destination + '-wal', destination + '-shm']) {
    if (await access(file).then(() => true, () => false)) throw new Error('Refusing to overwrite existing database: ' + file);
  }
  await mkdir(path.dirname(destination), { recursive: true });
  const stageDir = await mkdtemp(path.join(path.dirname(destination), '.pahub-import-'));
  const stageFile = path.join(stageDir, 'stage.db');
  let sqlite: DatabaseSync | undefined;
  try {
    sqlite = new DatabaseSync(stageFile);
    if (content.trimStart().startsWith('{')) {
      const data: unknown = JSON.parse(content);
      normalizeLegacyExport(data);
      validateExport(data);
      sqlite.exec('PRAGMA foreign_keys = ON');
      initializeSchema(sqlite);
      const realtime = new PcfRealtime();
      const writer = new ProjectWriter(new PcfStorage(sqlite,stageDir),realtime);
      sqlite.exec('SAVEPOINT pahub_import');
      try {
        for (const entry of data.projects) {
          const verification = await writer.save(entry.project.id,entry.project,entry.reviewTracker || {},'import');
          if (!verification.ok) throw new Error('Project import verification failed: ' + JSON.stringify(verification));
        }
        writeAudit(sqlite,{table:'FULL_DB',action:'IMPORT',detail:{imported:data.projects.length},source:'offline-import'},null);
        sqlite.exec('RELEASE pahub_import');
      } catch (error) { sqlite.exec('ROLLBACK TO pahub_import; RELEASE pahub_import'); throw error; }
      finally { realtime.close(); }
    } else {
      // A Wrangler full dump carries its own schema/transactions. A seed or data-only dump does not.
      const hasSchema = /\bCREATE\s+TABLE\b/i.test(content);
      if (!hasSchema) initializeSchema(sqlite);
      // Dumps can insert child rows before parent rows. Validate all foreign keys afterwards.
      sqlite.exec('PRAGMA foreign_keys = OFF');
      sqlite.exec(normalizeLegacySql(content));
      sqlite.exec('PRAGMA foreign_keys = ON');
      // Keep the documented legacy recovery copy outside the disposable stage.
      initializeSchema(sqlite, { snapshotBackupDir: path.join(path.dirname(destination), 'backups') });
    }
    const integrity = sqlite.prepare('PRAGMA integrity_check').get()!;
    if (integrity.integrity_check !== 'ok') throw new Error('SQLite integrity check failed: ' + JSON.stringify(integrity));
    const counts = {
      projects: Number(sqlite.prepare('SELECT COUNT(*) AS n FROM projects').get()!.n),
      drawings: Number(sqlite.prepare('SELECT COUNT(*) AS n FROM drawings').get()!.n),
      audit_log: Number(sqlite.prepare('SELECT COUNT(*) AS n FROM audit_log').get()!.n),
    };
    sqlite.close(); sqlite = undefined;
    // Stage and destination have the same parent filesystem. Publish only the
    // complete closed database, without ever overwriting an existing destination.
    await link(stageFile, destination);
    console.log('Imported ' + path.basename(source) + ' -> ' + destination);
    console.log(JSON.stringify({ ...counts, integrity: 'ok' }));
    return counts;
  } finally {
    try { sqlite?.close(); }
    finally {
      await rm(stageDir, { recursive: true, force: true }).catch(error => {
        console.warn('Could not clean temporary import directory:', stageDir, error);
      });
    }
  }
}

export async function runImport(args = process.argv.slice(2)) {
  const config = readConfig();
  if (args.includes('--help') || !args.length) {
    console.log('Usage: npm run hub:import-d1 -- SOURCE.sql|SOURCE.json [--db PATH]');
    return;
  }
  if (args.length !== 1 && (args.length !== 3 || args[1] !== '--db')) throw new Error('Invalid arguments; use --help');
  await importData(path.resolve(ROOT_DIR, args[0]), path.resolve(ROOT_DIR, args[2] || config.dbPath));
}
