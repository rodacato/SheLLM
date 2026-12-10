const { describe, it, mock, before, after } = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');

describe('admin /admin/keys', () => {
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
    const { closeDb } = require('../../src/db');
    closeDb();
  });

  it('rejects unauthenticated request', async () => {
    const res = await request(app).get('/admin/keys');
    assert.strictEqual(res.status, 401);
  });

  it('GET /admin/keys returns empty list initially', async () => {
    const res = await request(app)
      .get('/admin/keys')
      .set('Authorization', `Basic ${adminCreds}`);

    assert.strictEqual(res.status, 200);
    assert.deepStrictEqual(res.body.keys, []);
  });

  it('POST /admin/keys creates a new key', async () => {
    const res = await request(app)
      .post('/admin/keys')
      .set('Authorization', `Basic ${adminCreds}`)
      .send({ name: 'test-client', rpm: 15 });

    assert.strictEqual(res.status, 201);
    assert.ok(res.body.key.raw_key.startsWith('shellm-'));
    assert.strictEqual(res.body.key.name, 'test-client');
    assert.strictEqual(res.body.key.rpm, 15);
    assert.ok(res.body.key.id);
    assert.ok(res.body.key.created_at);
  });

  it('POST /admin/keys rejects duplicate name', async () => {
    const res = await request(app)
      .post('/admin/keys')
      .set('Authorization', `Basic ${adminCreds}`)
      .send({ name: 'test-client' });

    assert.strictEqual(res.status, 400);
    assert.match(res.body.message, /already exists/);
  });

  it('POST /admin/keys rejects missing name', async () => {
    const res = await request(app)
      .post('/admin/keys')
      .set('Authorization', `Basic ${adminCreds}`)
      .send({});

    assert.strictEqual(res.status, 400);
    assert.match(res.body.message, /name/);
  });

  it('GET /admin/keys lists created clients', async () => {
    const res = await request(app)
      .get('/admin/keys')
      .set('Authorization', `Basic ${adminCreds}`);

    assert.strictEqual(res.status, 200);
    assert.ok(res.body.keys.length >= 1);
    const client = res.body.keys.find((k) => k.name === 'test-client');
    assert.ok(client);
    assert.strictEqual(client.rpm, 15);
    assert.ok(!('raw_key' in client), 'raw_key should not be in list');
  });

  it('PATCH /admin/keys/:id updates rpm', async () => {
    // Get the id first
    const list = await request(app)
      .get('/admin/keys')
      .set('Authorization', `Basic ${adminCreds}`);
    const id = list.body.keys.find((k) => k.name === 'test-client').id;

    const res = await request(app)
      .patch(`/admin/keys/${id}`)
      .set('Authorization', `Basic ${adminCreds}`)
      .send({ rpm: 50 });

    assert.strictEqual(res.status, 200);
    assert.strictEqual(res.body.key.rpm, 50);
  });

  it('PATCH /admin/keys/:id deactivates client', async () => {
    const list = await request(app)
      .get('/admin/keys')
      .set('Authorization', `Basic ${adminCreds}`);
    const id = list.body.keys.find((k) => k.name === 'test-client').id;

    const res = await request(app)
      .patch(`/admin/keys/${id}`)
      .set('Authorization', `Basic ${adminCreds}`)
      .send({ active: 0 });

    assert.strictEqual(res.status, 200);
    assert.strictEqual(res.body.key.active, 0);
  });

  it('PATCH /admin/keys/:id returns 404 for unknown id', async () => {
    const res = await request(app)
      .patch('/admin/keys/99999')
      .set('Authorization', `Basic ${adminCreds}`)
      .send({ rpm: 5 });

    assert.strictEqual(res.status, 404);
  });

  it('PATCH /admin/keys/:id with nothing to change is a bad request, not a missing key', async () => {
    const list = await request(app)
      .get('/admin/keys')
      .set('Authorization', `Basic ${adminCreds}`);
    const id = list.body.keys.find((k) => k.name === 'test-client').id;

    for (const body of [{}, { unknown_field: 1 }]) {
      const res = await request(app)
        .patch(`/admin/keys/${id}`)
        .set('Authorization', `Basic ${adminCreds}`)
        .send(body);
      assert.strictEqual(res.status, 400, JSON.stringify(body));
    }
  });

  it('GET /admin/audit treats a limit below 1 as the default, not as unlimited', async () => {
    const { insertAuditLog } = require('../../src/db');
    for (let i = 0; i < 101; i++) insertAuditLog({ action: 'updated', resource: 'key', resource_id: 1 });

    for (const limit of ['-5', '0']) {
      const res = await request(app)
        .get(`/admin/audit?limit=${limit}`)
        .set('Authorization', `Basic ${adminCreds}`);
      assert.strictEqual(res.status, 200);
      assert.ok(res.body.logs.length <= 100, `limit=${limit} returned ${res.body.logs.length}`);
    }
    const one = await request(app)
      .get('/admin/audit?limit=1')
      .set('Authorization', `Basic ${adminCreds}`);
    assert.strictEqual(one.body.logs.length, 1);
  });

  it('GET /admin/audit filters by both string and numeric resource_id values', async () => {
    const { insertAuditLog } = require('../../src/db');
    insertAuditLog({ action: 'update', resource: 'provider', resource_id: 'claude', details: '{"enabled":0}' });
    insertAuditLog({ action: 'cleared', resource: 'logs', resource_id: '*', details: '{}' });
    insertAuditLog({ action: 'request', resource: 'update', resource_id: 'v1.27.0', details: '{}' });
    insertAuditLog({ action: 'updated', resource: 'key', resource_id: 4242, details: '{}' });

    const byProvider = await request(app)
      .get('/admin/audit?resource_id=claude')
      .set('Authorization', `Basic ${adminCreds}`);
    assert.strictEqual(byProvider.status, 200);
    assert.ok(byProvider.body.logs.length >= 1);
    assert.ok(byProvider.body.logs.every((entry) => entry.resource_id === 'claude'));

    const byWildcard = await request(app)
      .get('/admin/audit?resource_id=*')
      .set('Authorization', `Basic ${adminCreds}`);
    assert.strictEqual(byWildcard.status, 200);
    assert.ok(byWildcard.body.logs.length >= 1);
    assert.ok(byWildcard.body.logs.every((entry) => entry.resource_id === '*'));

    const byRelease = await request(app)
      .get('/admin/audit?resource_id=v1.27.0')
      .set('Authorization', `Basic ${adminCreds}`);
    assert.strictEqual(byRelease.status, 200);
    assert.ok(byRelease.body.logs.length >= 1);
    assert.ok(byRelease.body.logs.every((entry) => entry.resource_id === 'v1.27.0'));

    const byKeyId = await request(app)
      .get('/admin/audit?resource_id=4242')
      .set('Authorization', `Basic ${adminCreds}`);
    assert.strictEqual(byKeyId.status, 200);
    assert.strictEqual(byKeyId.body.logs.length, 1);
    assert.strictEqual(byKeyId.body.logs[0].resource_id, 4242);
  });

  // Auth and the expiry pruner both read expires_at: auth as UTC when it carries no zone, the
  // pruner through SQLite's datetime(), which reads only ISO 8601.
  describe('expires_at', () => {
    const create = (expires_at) => request(app)
      .post('/admin/keys')
      .set('Authorization', `Basic ${adminCreds}`)
      .send({ name: `exp-${Math.random()}`, expires_at });
    const edit = (id, expires_at) => request(app)
      .patch(`/admin/keys/${id}`)
      .set('Authorization', `Basic ${adminCreds}`)
      .send({ expires_at });

    it('is accepted on create only as an ISO 8601 instant in the future', async () => {
      for (const refused of [
        'December 9, 2099',
        '2020-01-01T00:00:00Z',
        '2099-01-01T00:00:00+0530',
        '2099-01-01junk',
        '2099-06-01Z',
        '2099-02-31T00:00:00Z',
        '2099-13-01',
        '2030-02-31',
        '2030-02-29T12:00:00Z',
        '2030-04-31T00:00:00Z',
        '2030-06-01Z',
        '2030-06-01+02:00',
        '2030-06-01T25:00:00Z',
      ]) {
        assert.strictEqual((await create(refused)).status, 400, refused);
      }
      const zoneless = new Date(Date.now() + 3600000).toISOString().slice(0, 19);
      assert.strictEqual((await create(zoneless)).status, 201);
    });

    it('stores expires_at in a form SQLite pruneExpiredKeys can parse', async () => {
      const { getDb, pruneExpiredKeys } = require('../../src/db');
      const created = await create('2030-06-01');
      assert.strictEqual(created.status, 201);

      const edited = await edit(created.body.key.id, '2020-06-01');
      assert.strictEqual(edited.status, 200);

      pruneExpiredKeys();
      const row = getDb().prepare('SELECT active FROM clients WHERE id = ?').get(created.body.key.id);
      assert.strictEqual(row.active, 0, 'accepted expires_at must be pruned by SQLite datetime()');
    });

    it('may be resent in the past on an edit, as the dashboard does for an expired key', async () => {
      const key = await create(new Date(Date.now() + 3600000).toISOString());
      assert.strictEqual((await edit(key.body.key.id, '2020-01-01T00:00:00.000Z')).status, 200);
      assert.strictEqual((await edit(key.body.key.id, 'December 9, 2099')).status, 400);
      assert.strictEqual((await edit(key.body.key.id, '2030-02-31')).status, 400);
      assert.strictEqual((await edit(key.body.key.id, '2030-06-01Z')).status, 400);
    });
  });

  it('refuses a description that is not a string instead of clearing the stored one', async () => {
    const created = await request(app)
      .post('/admin/keys')
      .set('Authorization', `Basic ${adminCreds}`)
      .send({ name: `desc-${Math.random()}`, description: 'kept' });
    assert.strictEqual(created.status, 201);
    const refused = await request(app)
      .post('/admin/keys')
      .set('Authorization', `Basic ${adminCreds}`)
      .send({ name: `desc-${Math.random()}`, description: 123 });
    assert.strictEqual(refused.status, 400);

    const id = created.body.key.id;
    const patched = await request(app)
      .patch(`/admin/keys/${id}`)
      .set('Authorization', `Basic ${adminCreds}`)
      .send({ description: { text: 'x' } });
    assert.strictEqual(patched.status, 400);
    const list = await request(app).get('/admin/keys').set('Authorization', `Basic ${adminCreds}`);
    assert.strictEqual(list.body.keys.find((k) => k.id === id).description, 'kept');
  });

  it('POST /admin/keys/:id/rotate returns new key', async () => {
    // Re-activate and get id
    const list = await request(app)
      .get('/admin/keys')
      .set('Authorization', `Basic ${adminCreds}`);
    const id = list.body.keys.find((k) => k.name === 'test-client').id;

    // Re-activate
    await request(app)
      .patch(`/admin/keys/${id}`)
      .set('Authorization', `Basic ${adminCreds}`)
      .send({ active: 1 });

    const res = await request(app)
      .post(`/admin/keys/${id}/rotate`)
      .set('Authorization', `Basic ${adminCreds}`);

    assert.strictEqual(res.status, 200);
    assert.ok(res.body.key.raw_key.startsWith('shellm-'));
    assert.strictEqual(res.body.key.id, id);
    assert.strictEqual(res.body.key.key_suffix, res.body.key.raw_key.slice(-4));

    const after = await request(app)
      .get('/admin/keys')
      .set('Authorization', `Basic ${adminCreds}`);
    assert.strictEqual(after.body.keys.find((k) => k.id === id).key_suffix, res.body.key.key_suffix,
      'the list identifies the key by the end of one that no longer works');
  });

  it('POST /admin/keys/:id/rotate returns 404 for unknown id', async () => {
    const res = await request(app)
      .post('/admin/keys/99999/rotate')
      .set('Authorization', `Basic ${adminCreds}`);

    assert.strictEqual(res.status, 404);
  });

  it('DELETE /admin/keys/:id deletes client', async () => {
    // Create a throwaway client
    const created = await request(app)
      .post('/admin/keys')
      .set('Authorization', `Basic ${adminCreds}`)
      .send({ name: 'delete-me' });

    const id = created.body.key.id;

    const res = await request(app)
      .delete(`/admin/keys/${id}`)
      .set('Authorization', `Basic ${adminCreds}`);

    assert.strictEqual(res.status, 200);
    assert.strictEqual(res.body.deleted, true);

    // Verify it's gone
    const list = await request(app)
      .get('/admin/keys')
      .set('Authorization', `Basic ${adminCreds}`);
    assert.ok(!list.body.keys.find((k) => k.name === 'delete-me'));
  });

  it('DELETE /admin/keys/:id returns 404 for unknown id', async () => {
    const res = await request(app)
      .delete('/admin/keys/99999')
      .set('Authorization', `Basic ${adminCreds}`);

    assert.strictEqual(res.status, 404);
  });

  it('created key can authenticate to /v1/models', async () => {
    const created = await request(app)
      .post('/admin/keys')
      .set('Authorization', `Basic ${adminCreds}`)
      .send({ name: 'auth-test-client' });

    const rawKey = created.body.key.raw_key;

    const res = await request(app)
      .get('/v1/models')
      .set('Authorization', `Bearer ${rawKey}`);

    assert.strictEqual(res.status, 200);
    assert.strictEqual(res.body.object, 'list');
  });
  describe('renaming a key', () => {
    const createKey = async (name) => {
      const res = await request(app)
        .post('/admin/keys')
        .set('Authorization', `Basic ${adminCreds}`)
        .send({ name })
        .expect(201);
      return res.body.key.id;
    };

    const rename = (id, name) => request(app)
      .patch(`/admin/keys/${id}`)
      .set('Authorization', `Basic ${adminCreds}`)
      .send({ name });

    it('renames the key and keeps its other fields', async () => {
      const id = await createKey('before-rename');

      const res = await rename(id, '  after-rename  ');

      assert.strictEqual(res.status, 200);
      assert.strictEqual(res.body.key.name, 'after-rename');
      assert.strictEqual(res.body.key.rpm, 10);
    });

    it('relabels the key\'s logs so filtering by the new name finds its history', async () => {
      const id = await createKey('history-old');
      const otherId = await createKey('history-bystander');
      const { insertRequestLog } = require('../../src/db');
      insertRequestLog({ client_id: id, client_name: 'history-old', status: 200 });
      insertRequestLog({ client_id: otherId, client_name: 'history-bystander', status: 200 });

      await rename(id, 'history-new').expect(200);

      const renamed = await request(app).get('/admin/logs?client=history-new').set('Authorization', `Basic ${adminCreds}`);
      const stale = await request(app).get('/admin/logs?client=history-old').set('Authorization', `Basic ${adminCreds}`);
      const bystander = await request(app).get('/admin/logs?client=history-bystander').set('Authorization', `Basic ${adminCreds}`);
      assert.strictEqual(renamed.body.total, 1);
      assert.strictEqual(stale.body.total, 0);
      assert.strictEqual(bystander.body.total, 1, 'another key\'s logs are untouched');
    });

    it('rejects a name another key already has, and leaves the key as it was', async () => {
      await createKey('taken-name');
      const id = await createKey('wants-taken-name');

      const res = await rename(id, 'taken-name');

      assert.strictEqual(res.status, 400);
      assert.match(res.body.message, /already exists/);
      const list = await request(app).get('/admin/keys').set('Authorization', `Basic ${adminCreds}`);
      assert.strictEqual(list.body.keys.find((k) => k.id === id).name, 'wants-taken-name');
    });

    it('rejects a blank name', async () => {
      const id = await createKey('not-blankable');

      const res = await rename(id, '   ');

      assert.strictEqual(res.status, 400);
    });
  });

  describe('usage per key', () => {
    it('reports requests, spend and last use for a key', async () => {
      const created = await request(app)
        .post('/admin/keys')
        .set('Authorization', `Basic ${adminCreds}`)
        .send({ name: 'usage-reported' });

      const { insertRequestLog } = require('../../src/db');
      insertRequestLog({ client_id: created.body.key.id, client_name: 'usage-reported', status: 200, tokens: 120, cost_usd: 0.02 });
      insertRequestLog({ client_id: created.body.key.id, client_name: 'usage-reported', status: 400, error_code: 'invalid_request' });

      const res = await request(app).get('/admin/keys').set('Authorization', `Basic ${adminCreds}`);
      const key = res.body.keys.find((k) => k.name === 'usage-reported');

      assert.strictEqual(key.usage.requests, 2);
      assert.strictEqual(key.usage.errors, 1);
      assert.strictEqual(key.usage.tokens, 120);
      assert.ok(key.usage.last_used_at, 'expected a last use timestamp');
    });

    it('gives a recreated name inherits no usage from the key it replaced', async () => {
      const db = require('../../src/db');
      const first = await request(app)
        .post('/admin/keys')
        .set('Authorization', `Basic ${adminCreds}`)
        .send({ name: 'recycled' });

      db.insertRequestLog({ client_id: first.body.key.id, client_name: 'recycled', status: 200, tokens: 999, cost_usd: 5 });

      await request(app)
        .delete(`/admin/keys/${first.body.key.id}`)
        .set('Authorization', `Basic ${adminCreds}`)
        .expect(200);

      const second = await request(app)
        .post('/admin/keys')
        .set('Authorization', `Basic ${adminCreds}`)
        .send({ name: 'recycled' })
        .expect(201);

      const res = await request(app).get('/admin/keys').set('Authorization', `Basic ${adminCreds}`);
      const key = res.body.keys.find((k) => k.id === second.body.key.id);

      assert.strictEqual(key.usage.requests, 0, 'the replacement starts empty');
      assert.strictEqual(key.usage.tokens, 0);
      assert.strictEqual(key.usage.last_used_at, null);
    });
  });
});
