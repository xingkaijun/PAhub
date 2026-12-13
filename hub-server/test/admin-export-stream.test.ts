import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { brotliDecompressSync, gunzipSync } from 'node:zlib';
import { createHub } from '../src/app.ts';
import { AdminApi } from '../src/admin-api.ts';
import { initializeSchema } from '../src/database.ts';
import { PcfStorage } from '../src/pcf-storage.ts';
import { PcfRealtime } from '../src/pcf-realtime.ts';
import { ProjectWriter } from '../src/project-write.ts';

const keys = ['PORT', 'PAHUB_DATA_DIR', 'PAPC_DB_PATH', 'PAPC_DIST_DIR', 'API_TOKEN', 'ADMIN_PASSWORD'];
const previous = Object.fromEntries(keys.map(key => [key, process.env[key]]));
const dir = await mkdtemp(path.join(tmpdir(), 'pahub-export-stream-'));
Object.assign(process.env, {
  PORT: '0',
  PAHUB_DATA_DIR: dir,
  PAPC_DB_PATH: path.join(dir, 'papc.db'),
  PAPC_DIST_DIR: path.join(process.cwd(), 'dist'),
  API_TOKEN: '',
  ADMIN_PASSWORD: 'export-test-password',
});

async function login(base: string, password: string): Promise<string> {
  const response = await fetch(base + '/api/session', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ password }),
  });
  assert.equal(response.status, 200);
  return response.headers.get('set-cookie')!.split(';')[0];
}

function rawGet(urlString: string, headers: Record<string, string>): Promise<{ status: number; headers: http.IncomingHttpHeaders; body: Buffer }> {
  return new Promise((resolve, reject) => {
    const req = http.get(urlString, { headers }, res => {
      const chunks: Buffer[] = [];
      res.on('data', chunk => chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)));
      res.on('end', () => resolve({ status: res.statusCode ?? 0, headers: res.headers, body: Buffer.concat(chunks) }));
      res.on('error', reject);
    });
    req.on('error', reject);
  });
}

test('/api/admin/api/export sets security/cache headers and streams valid JSON uncompressed, gzip, and br', async () => {
  const hub = await createHub({ host: '127.0.0.1' });
  const base = 'http://127.0.0.1:' + hub.port;
  try {
    const cookie = await login(base, 'export-test-password');
    hub.db.prepare('INSERT INTO projects (id, name) VALUES (?, ?)').run('proj-b', 'Beta Project');
    hub.db.prepare('INSERT INTO projects (id, name) VALUES (?, ?)').run('proj-a', 'Alpha Project');

    for (const encoding of ['identity', 'gzip', 'br'] as const) {
      const res = await rawGet(base + '/api/admin/api/export', {
        Cookie: cookie,
        'Accept-Encoding': encoding,
      });
      assert.equal(res.status, 200, encoding);
      assert.equal(res.headers['cache-control'], 'no-store', encoding);
      assert.equal(res.headers['x-content-type-options'], 'nosniff', encoding);
      assert.match(String(res.headers['content-disposition'] || ''), /^attachment; filename="papc_db_export_\d{4}-\d{2}-\d{2}\.json"$/);

      let jsonText: string;
      if (encoding === 'gzip') {
        assert.equal(res.headers['content-encoding'], 'gzip');
        jsonText = gunzipSync(res.body).toString('utf8');
      } else if (encoding === 'br') {
        assert.equal(res.headers['content-encoding'], 'br');
        jsonText = brotliDecompressSync(res.body).toString('utf8');
      } else {
        assert.equal(res.headers['content-encoding'], undefined);
        jsonText = res.body.toString('utf8');
      }

      const parsed = JSON.parse(jsonText) as { exportedAt: string; projectCount: number; projects: Array<{ project: { id: string; name: string } }> };
      assert.equal(parsed.projectCount, 2);
      assert.deepEqual(parsed.projects.map(p => p.project.id), ['proj-a', 'proj-b']);

      // Also verify fetch() decodes each encoding cleanly.
      const fetched = await fetch(base + '/api/admin/api/export', {
        headers: { Cookie: cookie, 'Accept-Encoding': encoding },
      });
      assert.equal(fetched.status, 200, encoding);
      assert.equal(fetched.headers.get('cache-control'), 'no-store', encoding);
      assert.equal(fetched.headers.get('x-content-type-options'), 'nosniff', encoding);
      const fetchedJson = await fetched.json() as { projectCount: number; projects: Array<{ project: { id: string } }> };
      assert.equal(fetchedJson.projectCount, 2);
      assert.deepEqual(fetchedJson.projects.map(p => p.project.id), ['proj-a', 'proj-b']);
    }
  } finally {
    await hub.close();
  }
});

test('pre-flush export setup failure and streaming failure clear Content-Encoding and return clean 500 JSON', async () => {
  const hub = await createHub({ host: '127.0.0.1' });
  const base = 'http://127.0.0.1:' + hub.port;
  try {
    const cookie = await login(base, 'export-test-password');

    // 1. Pre-flush setup error inside exportProjects (e.g. missing dbPath) fails before first yield -> clean 500 JSON without Content-Encoding.
    const brokenAdmin = new AdminApi(hub.db, path.join(dir, 'does-not-exist', 'missing.db'), { enabled: true, hasSession: () => true }, hub.writer);
    hub.router.add({
      pattern: /^\/api\/test-broken-export$/,
      methods: ['GET'],
      auth: 'none',
      handle: () => brokenAdmin.handle(new Request('http://pahub.local/api/admin/api/export', { method: 'GET' })),
    });
    const setupRes = await rawGet(base + '/api/test-broken-export', {
      Cookie: cookie,
      'Accept-Encoding': 'gzip',
    });
    assert.equal(setupRes.status, 500);
    assert.equal(setupRes.headers['content-encoding'], undefined);
    assert.equal(setupRes.headers['content-disposition'], undefined);
    assert.equal(setupRes.headers['cache-control'], 'no-store');
    assert.deepEqual(JSON.parse(setupRes.body.toString('utf8')), { error: 'Internal server error' });

    // 2. Streaming Content-Disposition response throwing before first flush clears stale Content-Encoding.
    hub.router.add({
      pattern: /^\/api\/test-stream-fail$/,
      methods: ['GET'],
      auth: 'none',
      handle: () => {
        const body = new ReadableStream<Uint8Array>({
          pull() {
            throw new Error('pre-flush stream failure');
          },
        });
        return new Response(body, {
          headers: {
            'Content-Type': 'application/json',
            'Content-Disposition': 'attachment; filename="fail.json"',
            'Cache-Control': 'no-store',
            'X-Content-Type-Options': 'nosniff',
          },
        });
      },
    });

    for (const encoding of ['gzip', 'br'] as const) {
      const rawFail = await rawGet(base + '/api/test-stream-fail', {
        'Accept-Encoding': encoding,
      });
      assert.equal(rawFail.status, 500, encoding);
      assert.equal(rawFail.headers['content-encoding'], undefined, encoding);
      assert.equal(rawFail.headers['content-disposition'], undefined, encoding);
      assert.equal(rawFail.headers['cache-control'], 'no-store', encoding);
      assert.deepEqual(JSON.parse(rawFail.body.toString('utf8')), { error: 'Internal server error' });

      const fetchFail = await fetch(base + '/api/test-stream-fail', {
        headers: { 'Accept-Encoding': encoding },
      });
      assert.equal(fetchFail.status, 500, encoding);
      assert.equal(fetchFail.headers.get('content-encoding'), null, encoding);
      assert.deepEqual(await fetchFail.json(), { error: 'Internal server error' });
    }
  } finally {
    await hub.close();
  }
});

test('discarding /admin/api/export Response without consuming body does not hold a SQLite lock or block writes', async () => {
  const nonWalDir = await mkdtemp(path.join(tmpdir(), 'pahub-export-nowal-'));
  const nonWalPath = path.join(nonWalDir, 'papc.db');
  const db = new DatabaseSync(nonWalPath);
  const realtime = new PcfRealtime();
  try {
    initializeSchema(db);
    const writer = new ProjectWriter(new PcfStorage(db, nonWalDir), realtime);
    const admin = new AdminApi(db, nonWalPath, { enabled: true, hasSession: () => true }, writer);
    const response = await admin.handle(new Request('http://pahub.local/api/admin/api/export'));
    assert.equal(response.status, 200);
    // Intentionally discard `response` without reading or cancelling `response.body`.
    db.prepare('INSERT INTO reviewers (id, display_name) VALUES (?, ?)').run('rev-1', 'Reviewer 1');
    assert.equal(db.prepare('SELECT COUNT(*) AS n FROM reviewers WHERE id = ?').get('rev-1')?.n, 1);
  } finally {
    realtime.close();
    db.close();
    await rm(nonWalDir, { recursive: true, force: true });
  }
});

test.after(async () => {
  for (const [key, value] of Object.entries(previous)) {
    if (value === undefined) delete process.env[key]; else process.env[key] = value;
  }
  await rm(dir, { recursive: true, force: true });
});
