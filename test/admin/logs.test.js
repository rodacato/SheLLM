const { describe, it, mock, before, after } = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');

describe('admin /admin/logs', () => {
  let request;
  let app;
  const adminCreds = Buffer.from('admin:test-admin-pass').toString('base64');

  before(() => {
    mock.module(path.resolve(__dirname, '../../src/providers/base.js'), {
      namedExports: {
        execute: mock.fn(async () => ({
          stdout: 'v1.0.0', stderr: '', duration_ms: 10,
        })),
        stripNonPrintable: (t) => t,
      },
    });

    process.env.SHELLM_ADMIN_PASSWORD = 'test-admin-pass';

    mock.module('dotenv', {
      namedExports: { config: () => {} },
      defaultExport: { config: () => {} },
    });

    for (const key of Object.keys(require.cache)) {
      if (key.includes('/src/') || key.includes('dotenv')) {
        delete require.cache[key];
      }
    }

    const { initDb, closeDb, insertRequestLog } = require('../../src/db');
    try { closeDb(); } catch { /* ignore */ }
    initDb(':memory:');

    // Seed some log entries
    insertRequestLog({ request_id: 'req-1', client_name: 'app1', provider: 'claude', model: 'claude', status: 200, duration_ms: 1500, queued_ms: 100, tokens: 500, cost_usd: 0.01 });
    insertRequestLog({ request_id: 'req-2', client_name: 'app1', provider: 'codex', model: 'codex', status: 200, duration_ms: 2000, queued_ms: 50, tokens: 300, cost_usd: 0.005 });
    insertRequestLog({ request_id: 'req-3', client_name: 'app2', provider: 'claude', model: 'claude', status: 400, duration_ms: 10, queued_ms: null, tokens: null, cost_usd: null });
    insertRequestLog({ request_id: 'req-4', client_name: null, provider: 'cerebras', model: 'cerebras', status: 502, duration_ms: 5000, queued_ms: 200, tokens: null, cost_usd: null });

    request = require('supertest');
    app = require('../../src/server');
  });

  after(() => {
    delete process.env.SHELLM_ADMIN_PASSWORD;
    const { closeDb } = require('../../src/db');
    closeDb();
  });

  it('returns all logs with default pagination', async () => {
    const res = await request(app)
      .get('/admin/logs')
      .set('Authorization', `Basic ${adminCreds}`);

    assert.strictEqual(res.status, 200);
    assert.ok(Array.isArray(res.body.logs));
    assert.strictEqual(res.body.logs.length, 4);
    assert.strictEqual(res.body.total, 4);
    assert.strictEqual(res.body.limit, 50);
    assert.strictEqual(res.body.offset, 0);
  });

  it('returns logs in descending order', async () => {
    const res = await request(app)
      .get('/admin/logs')
      .set('Authorization', `Basic ${adminCreds}`);

    assert.strictEqual(res.body.logs[0].request_id, 'req-4');
    assert.strictEqual(res.body.logs[3].request_id, 'req-1');
  });

  it('respects limit and offset', async () => {
    const res = await request(app)
      .get('/admin/logs?limit=2&offset=1')
      .set('Authorization', `Basic ${adminCreds}`);

    assert.strictEqual(res.body.logs.length, 2);
    assert.strictEqual(res.body.total, 4);
    assert.strictEqual(res.body.limit, 2);
    assert.strictEqual(res.body.offset, 1);
  });

  it('caps limit at 200', async () => {
    const res = await request(app)
      .get('/admin/logs?limit=999')
      .set('Authorization', `Basic ${adminCreds}`);

    assert.strictEqual(res.body.limit, 200);
  });

  it('filters by provider', async () => {
    const res = await request(app)
      .get('/admin/logs?provider=claude')
      .set('Authorization', `Basic ${adminCreds}`);

    assert.strictEqual(res.body.total, 2);
    for (const log of res.body.logs) {
      assert.strictEqual(log.provider, 'claude');
    }
  });

  it('filters by client', async () => {
    const res = await request(app)
      .get('/admin/logs?client=app2')
      .set('Authorization', `Basic ${adminCreds}`);

    assert.strictEqual(res.body.total, 1);
    assert.strictEqual(res.body.logs[0].client_name, 'app2');
  });

  it('filters by exact status code', async () => {
    const res = await request(app)
      .get('/admin/logs?status=502')
      .set('Authorization', `Basic ${adminCreds}`);

    assert.strictEqual(res.body.total, 1);
    assert.strictEqual(res.body.logs[0].status, 502);
  });

  it('filters by status class (2 → 2xx)', async () => {
    const res = await request(app)
      .get('/admin/logs?status=2')
      .set('Authorization', `Basic ${adminCreds}`);

    assert.strictEqual(res.body.total, 2);
    for (const log of res.body.logs) {
      assert.ok(log.status >= 200 && log.status < 300);
    }
  });

  it('rejects unauthenticated request', async () => {
    const res = await request(app).get('/admin/logs');
    assert.strictEqual(res.status, 401);
  });

  it('each log entry has correct shape', async () => {
    const res = await request(app)
      .get('/admin/logs')
      .set('Authorization', `Basic ${adminCreds}`);

    for (const log of res.body.logs) {
      assert.ok('id' in log);
      assert.ok('request_id' in log);
      assert.ok('provider' in log);
      assert.ok('model' in log);
      assert.ok('status' in log);
      assert.ok('duration_ms' in log);
      assert.ok('created_at' in log);
    }
  });

  // --- Export CSV ---

  it('GET /admin/logs/export returns CSV with correct headers', async () => {
    const res = await request(app)
      .get('/admin/logs/export')
      .set('Authorization', `Basic ${adminCreds}`);

    assert.strictEqual(res.status, 200);
    assert.ok(res.headers['content-type'].includes('text/csv'));
    assert.ok(res.headers['content-disposition'].startsWith('attachment; filename="shellm-logs-'));

    const lines = res.text.trim().split('\n');
    const header = lines[0].split(',');
    assert.deepStrictEqual(
      header,
      ['id', ...require('../../src/db/request-logs').LOG_FIELDS, 'created_at'],
      'the export carries every stored column, in insert order',
    );
    assert.ok(header.includes('cache_read_tokens'), 'cache counters are exportable for offline analysis');
    // 4 seeded rows + 1 header
    assert.strictEqual(lines.length, 5);
  });

  it('export respects provider filter', async () => {
    const res = await request(app)
      .get('/admin/logs/export?provider=claude')
      .set('Authorization', `Basic ${adminCreds}`);

    const lines = res.text.trim().split('\n');
    // header + 2 claude rows
    assert.strictEqual(lines.length, 3);
    for (const line of lines.slice(1)) {
      assert.ok(line.includes('claude'));
    }
  });

  it('export returns header-only CSV when no matching rows', async () => {
    const res = await request(app)
      .get('/admin/logs/export?provider=nonexistent')
      .set('Authorization', `Basic ${adminCreds}`);

    const lines = res.text.trim().split('\n');
    assert.strictEqual(lines.length, 1);
    assert.ok(lines[0].startsWith('id,'));
  });

  it('export escapes formula injection characters', async () => {
    const { insertRequestLog } = require('../../src/db');
    insertRequestLog({ request_id: '=CMD()', client_name: '+danger', provider: 'claude', model: 'claude', status: 200, duration_ms: 10, queued_ms: 0, tokens: 0, cost_usd: 0 });

    const res = await request(app)
      .get('/admin/logs/export?provider=claude')
      .set('Authorization', `Basic ${adminCreds}`);

    const lines = res.text.trim().split('\n');
    // Newest row (formula-injected) is first data row (ORDER BY id DESC)
    const firstDataRow = lines[1];
    // Formula chars should be prefixed with '
    assert.ok(firstDataRow.includes("'=CMD()"), 'should escape = prefix');
    assert.ok(firstDataRow.includes("'+danger"), 'should escape + prefix');
  });

  it('filters by an ISO 8601 date-time, the format the spec documents', async () => {
    const { getDb } = require('../../src/db');
    const setTime = getDb().prepare('UPDATE request_logs SET created_at = ? WHERE request_id = ?');
    setTime.run('2026-01-05 09:00:00', 'req-1');
    setTime.run('2026-01-05 20:00:00', 'req-2');
    const ids = async (query) => {
      const res = await request(app).get(`/admin/logs?${query}`).set('Authorization', `Basic ${adminCreds}`);
      return res.body.logs.map((l) => l.request_id).sort();
    };

    assert.deepEqual(await ids('from=2026-01-05T08:00:00Z&to=2026-01-05T23:00:00Z'), ['req-1', 'req-2']);
    assert.deepEqual(await ids('from=2026-01-05T10:00:00Z&to=2026-01-05T22:00:00Z'), ['req-2']);
    assert.deepEqual(await ids('from=2026-01-05T10:00:00%2B02:00&to=2026-01-05T12:00:00%2B02:00'), ['req-1']);
    assert.deepEqual(await ids('from=2026-01-05 10:00:00&to=2026-01-05 22:00:00'), ['req-2']);
  });

  it('reads a date-only to as the whole of that day', async () => {
    const { getDb } = require('../../src/db');
    const today = new Date().toISOString().slice(0, 10);
    const expected = getDb().prepare('SELECT COUNT(*) AS n FROM request_logs WHERE date(created_at) = ?').get(today).n;
    assert.ok(expected > 0, 'the fixture must hold a row from today, or this proves nothing');

    const res = await request(app).get(`/admin/logs?from=${today}&to=${today}`).set('Authorization', `Basic ${adminCreds}`);
    assert.strictEqual(res.body.total, expected);
  });

  it('accepts a status class written as 5xx', async () => {
    const res = await request(app).get('/admin/logs?status=5xx').set('Authorization', `Basic ${adminCreds}`);
    assert.strictEqual(res.status, 200);
    assert.ok(res.body.total > 0);
    assert.ok(res.body.logs.every((log) => log.status >= 500 && log.status < 600));
  });

  it('refuses a filter it cannot read instead of answering with nothing or everything', async () => {
    for (const query of [
      'from=garbage',
      'to=garbage',
      'status=abc',
      'status=5x',
      'provider=claude&provider=codex',
      'status=200&status=500',
      'from=2026-01-01&from=2026-01-02',
    ]) {
      for (const route of ['/admin/logs', '/admin/logs/export']) {
        const res = await request(app).get(`${route}?${query}`).set('Authorization', `Basic ${adminCreds}`);
        assert.strictEqual(res.status, 400, `${route}?${query}`);
      }
    }
  });

  it('export rejects unauthenticated request', async () => {
    const res = await request(app).get('/admin/logs/export');
    assert.strictEqual(res.status, 401);
  });
});
