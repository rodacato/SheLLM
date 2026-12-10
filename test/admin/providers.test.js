const { describe, it, mock, before, after } = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');

describe('admin /admin/providers', () => {
  let request;
  let app;
  const adminCreds = Buffer.from('admin:test-admin-pass').toString('base64');

  before(() => {
    // Mock base.execute before any provider loads
    mock.module(path.resolve(__dirname, '../../src/providers/base.js'), {
      namedExports: {
        execute: mock.fn(async () => ({
          stdout: 'v1.0.0',
          stderr: '',
          duration_ms: 10,
        })),
        stripNonPrintable: (t) => t,
      },
    });

    process.env.SHELLM_ADMIN_PASSWORD = 'test-admin-pass';
    process.env.CEREBRAS_API_KEY = 'test-key';

    mock.module('dotenv', {
      namedExports: { config: () => {} },
      defaultExport: { config: () => {} },
    });

    // Clear cached modules to pick up env changes
    for (const key of Object.keys(require.cache)) {
      if (key.includes('/src/') || key.includes('dotenv')) {
        delete require.cache[key];
      }
    }

    // Initialize DB in-memory before requiring server
    const { initDb, closeDb } = require('../../src/db');
    try { closeDb(); } catch { /* ignore */ }
    initDb(':memory:');

    request = require('supertest');
    app = require('../../src/server');
  });

  after(() => {
    delete process.env.SHELLM_ADMIN_PASSWORD;
    delete process.env.CEREBRAS_API_KEY;
    const { closeDb } = require('../../src/db');
    closeDb();
  });

  it('GET /admin/providers returns all providers', async () => {
    const res = await request(app)
      .get('/admin/providers')
      .set('Authorization', `Basic ${adminCreds}`);

    assert.strictEqual(res.status, 200);
    assert.ok(Array.isArray(res.body.providers));
    assert.ok(res.body.providers.length >= 2);

    const names = res.body.providers.map((p) => p.name);
    assert.ok(names.includes('claude'));
    assert.ok(names.includes('codex'));

    // All enabled by default
    for (const prov of res.body.providers) {
      assert.strictEqual(prov.enabled, true);
      assert.ok(Array.isArray(prov.models));
    }
  });

  it('PATCH /admin/providers/:name disables a provider and records an audit entry', async () => {
    const { getAuditLogs } = require('../../src/db');
    const res = await request(app)
      .patch('/admin/providers/codex')
      .set('Authorization', `Basic ${adminCreds}`)
      .send({ enabled: 0 });

    assert.strictEqual(res.status, 200);
    assert.strictEqual(res.body.provider.enabled, false);
    assert.strictEqual(res.body.provider.name, 'codex');

    const [latest] = getAuditLogs({ limit: 1, resource_id: 'codex' });
    assert.ok(latest, 'single-field enabled toggle must write an audit log entry');
    assert.strictEqual(latest.action, 'update');
    assert.strictEqual(latest.resource, 'provider');
    assert.strictEqual(latest.resource_id, 'codex');
    assert.deepStrictEqual(JSON.parse(latest.details), { enabled: 0 });
  });

  it('PATCH /admin/providers/:name re-enables a provider', async () => {
    const res = await request(app)
      .patch('/admin/providers/codex')
      .set('Authorization', `Basic ${adminCreds}`)
      .send({ enabled: 1 });

    assert.strictEqual(res.status, 200);
    assert.strictEqual(res.body.provider.enabled, true);
  });

  it('PATCH /admin/providers/:name rejects unknown provider', async () => {
    const res = await request(app)
      .patch('/admin/providers/unknown')
      .set('Authorization', `Basic ${adminCreds}`)
      .send({ enabled: 1 });

    assert.strictEqual(res.status, 400);
  });

  it('PATCH /admin/providers/:name rejects missing enabled field', async () => {
    const res = await request(app)
      .patch('/admin/providers/claude')
      .set('Authorization', `Basic ${adminCreds}`)
      .send({});

    assert.strictEqual(res.status, 400);
  });

  it('PATCH /admin/providers/:name refuses a priority or capabilities it cannot store', async () => {
    for (const body of [{ priority: 'zzz' }, { priority: 1.5 }, { capabilities: 'str' }, { capabilities: [1] }, { enabled: 'false', priority: 2 }]) {
      const res = await request(app)
        .patch('/admin/providers/claude')
        .set('Authorization', `Basic ${adminCreds}`)
        .send(body);
      assert.strictEqual(res.status, 400, JSON.stringify(body));
    }

    const list = await request(app)
      .get('/admin/providers')
      .set('Authorization', `Basic ${adminCreds}`);
    assert.strictEqual(list.status, 200, 'a refused update must leave the providers readable');
  });

  it('GET /admin/providers reflects disabled state', async () => {
    // Disable codex
    await request(app)
      .patch('/admin/providers/codex')
      .set('Authorization', `Basic ${adminCreds}`)
      .send({ enabled: 0 });

    const res = await request(app)
      .get('/admin/providers')
      .set('Authorization', `Basic ${adminCreds}`);

    const codex = res.body.providers.find((p) => p.name === 'codex');
    assert.strictEqual(codex.enabled, false);

    // Re-enable for other tests
    await request(app)
      .patch('/admin/providers/codex')
      .set('Authorization', `Basic ${adminCreds}`)
      .send({ enabled: 1 });
  });

  it('rejects unauthenticated request', async () => {
    const res = await request(app).get('/admin/providers');
    assert.strictEqual(res.status, 401);
  });
  it('reports the circuit breaker state for every provider', async () => {
    const res = await request(app)
      .get('/admin/providers')
      .set('Authorization', `Basic ${adminCreds}`);

    assert.ok(res.body.providers.length > 0, 'no providers came back — this check proves nothing');
    for (const provider of res.body.providers) {
      assert.ok(provider.circuit, `${provider.name} reports no circuit`);
      assert.ok(['closed', 'open', 'half-open'].includes(provider.circuit.state), `unexpected state ${provider.circuit.state}`);
      assert.strictEqual(typeof provider.circuit.failures, 'number');
    }
  });
});
