import { readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { ROOT_DIR } from './config.ts';
import { parseHTML, scriptJSON } from './pcf-html.ts';
import { atomicWrite } from './atomic-write.ts';
import { TemplateCache } from './template-cache.ts';
import { cleanupLegacyImport, fail, type PcfData } from './pcf-model.ts';

export const TEMPLATE_VERSION = 8;
const template = new TemplateCache(path.join(ROOT_DIR, 'pcf/template/PG-PCF-hub.html'), process.env.NODE_ENV === 'development');
let cachedTemplateSplit: { source: string; prefix: string; suffix: string } | undefined;
/** Splits an HTML template around the single #pcf-data JSON payload so repeated renders avoid regex scans. */
export function splitDataBlock(html: string) {
  const matches = [...html.matchAll(/<script\b([^>]*)>([\s\S]*?)<\/script\s*>/gi)].filter(m => /\bid\s*=\s*(['"])pcf-data\1/i.test(m[1]));
  if (matches.length !== 1 || !/\btype\s*=\s*(['"])application\/json\1/i.test(matches[0][1])) fail('Expected one #pcf-data JSON script');
  const m = matches[0], start = m.index! + m[0].indexOf('>') + 1;
  return { prefix: html.slice(0, start), suffix: html.slice(start + m[2].length) };
}
export const currentTemplate = () => template.read();
export const templateVersion = (html: string) => Number(html.match(/name="pahub-template-version" content="(\d+)"/)?.[1] || 2);
export const renderTemplate = (data: PcfData) => {
  const source = currentTemplate();
  if (!cachedTemplateSplit || cachedTemplateSplit.source !== source) {
    cachedTemplateSplit = { source, ...splitDataBlock(source) };
  }
  return cachedTemplateSplit.prefix + scriptJSON(data) + cachedTemplateSplit.suffix;
};
export function upgradeFile(file: string, dryRun = false): { file: string; from: number; to: number; status: string; backup?: string; deletedToClean?: number; emptyRoundsToPrune?: number } {
  const original = readFileSync(file, 'utf8'), data = parseHTML(original), from = templateVersion(original);
  if (from >= TEMPLATE_VERSION) return { file, from, to: TEMPLATE_VERSION, status: 'current' };
  const legacy = data.deleted || [];
  data.hub ??= { rev: 0, entities: {} }; data.hub.tombstones ??= [];
  for (const t of legacy) {
    const records = t.type === 'comment' ? [t.data, ...(t.data.rounds || [])] : [t.data];
    for (const record of records) if (!data.hub.tombstones.some((x: any) => x.id === record.id)) data.hub.tombstones.push({ id: record.id, type: record === t.data && t.type === 'comment' ? 'comment' : 'round', parentId: t.type === 'comment' ? (record === t.data ? null : t.data.id) : t.parentId, clock: t.rev || data.hub.entities?.['deleted:' + t.id]?.rev || data.hub.rev, at: t.deletedAt });
  }
  data.deleted ??= []; data.roundRegister ??= []; data.circulation ??= []; data.approvalHistory ??= [];
  const cleanup = cleanupLegacyImport(data);
  const report = { deletedToClean: cleanup.deleted, emptyRoundsToPrune: cleanup.removed.length };
  const next = renderTemplate(data);
  if (JSON.stringify(parseHTML(next)) !== JSON.stringify(data)) throw Error('Template upgrade changed data');
  if (dryRun) return { file, from, to: TEMPLATE_VERSION, status: 'would-upgrade', ...report };
  const backup = file + '.bak-' + new Date().toISOString().replace(/[:.]/g, '-') + '-' + Date.now();
  writeFileSync(backup, original, { encoding: 'utf8', flag: 'wx' });
  atomicWrite(file, next);
  return { file, from, to: TEMPLATE_VERSION, status: 'upgraded', backup, ...report };
}
