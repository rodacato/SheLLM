'use strict';

const { describe, it, mock, before, after } = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');

// A key's monthly spend is read from request_logs (ADR-0013), so clearing the logs must not hand
// a capped key its budget back.
describe('DELETE /admin/logs', () => {
  let request;
  let app;
  let db;
  const adminCreds = Buffer.from('admin:test-admin-pass').toString('base64');

  before(() => {
    mock.module(path.resolve(__dirname, '../../src/providers/base.js'), {
      namedExports: {
        execute: mock.fn(async () => ({ stdout: 'v1.0.0', stderr: '', duration_ms: 10 })),
        stripNonPrintable: (t) => t,
      },
    });
    process.env.SHELLM_ADMIN_PASSWORD = 'test-admin-pass';
    mock.module('dotenv', { namedExports: { config: () => {} }, defaultExport: { config: () => {} } });
    for (const key of Object.keys(require.cache)) {
      if (key.includes('/src/') || key.includes('dotenv')) delete require.cache[key];
    }

    db = require('../../src/db');
    try { db.closeDb(); } catch { /* not open */ }
    db.initDb(':memory:');
    request = require('supertest');
    app = require('../../src/server');
  });

  after(() => {
    delete process.env.SHELLM_ADMIN_PASSWORD;
    db.closeDb();
  });

  it('keeps every key\'s spend this month, deletes the rest, and audits the clear', async () => {
    const capped = db.createClient({ name: 'capped', spend_limit_usd: 10 });
    const uncapped = db.createClient({ name: 'uncapped' });
    const log = (id, client, cost) => db.insertRequestLog({
      request_id: id, client_name: client.name, client_id: client.id, provider: 'claude', model: 'claude',
      status: 200, duration_ms: 10, cost_usd: cost,
    });
    log('c1', capped, 4.99);
    log('c2', capped, 5);
    log('u1', uncapped, 1);
    log('old', capped, 3);
    log('free', capped, null);
    db.insertRequestLog({ request_id: 'anon', provider: 'claude', model: 'claude', status: 401, duration_ms: 1 });
    db.getDb().prepare("UPDATE request_logs SET created_at = datetime('now', 'start of month', '-1 day') WHERE request_id = 'old'").run();

    assert.equal(db.spentThisMonth(capped.id), 9.99);
    const auditBefore = db.getAuditLogs({ limit: 500 }).length;

    const res = await request(app).delete('/admin/logs').set('Authorization', `Basic ${adminCreds}`);

    assert.equal(res.status, 200);
    assert.equal(db.spentThisMonth(capped.id), 9.99, 'clearing the logs refunded a capped key');
    const left = db.getDb().prepare('SELECT request_id FROM request_logs ORDER BY request_id').all().map((r) => r.request_id);
    // Uncapped keys keep theirs too, so a limit set after the clear still sees the month.
    assert.deepEqual(left, ['c1', 'c2', 'u1']);
    assert.deepEqual(res.body, { deleted: 3, kept: 3 });

    const audit = db.getAuditLogs({ limit: 500 });
    assert.equal(audit.length, auditBefore + 1, 'the clear left no audit entry');
    assert.equal(audit[0].resource, 'logs');
  });
});
