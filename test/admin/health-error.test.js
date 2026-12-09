'use strict';

const { describe, it, mock, before, after } = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');

describe('detailed health error shape', () => {
  const PASSWORD = 'health-error-test-pass';
  const adminAuth = `Basic ${Buffer.from(`admin:${PASSWORD}`).toString('base64')}`;
  let request;
  let app;

  before(() => {
    mock.module(path.resolve(__dirname, '../../src/infra/health.js'), {
      namedExports: {
        getHealthStatus: mock.fn(async () => {
          throw new Error('probe failed');
        }),
      },
    });

    process.env.SHELLM_ADMIN_PASSWORD = PASSWORD;

    for (const key of Object.keys(require.cache)) {
      if (key.includes('/src/')) delete require.cache[key];
    }

    const db = require('../../src/db');
    try { db.closeDb(); } catch { /* not open */ }
    db.initDb(':memory:');

    request = require('supertest');
    app = require('../../src/app');
  });

  after(() => {
    delete process.env.SHELLM_ADMIN_PASSWORD;
    require('../../src/db').closeDb();
  });

  for (const endpoint of ['/health/detailed', '/admin/health']) {
    it(`${endpoint} formats a 500 through src/errors.js`, async () => {
      const res = await request(app)
        .get(endpoint)
        .set('Authorization', adminAuth);

      assert.strictEqual(res.status, 500);
      assert.strictEqual(res.body.error, 'internal_error');
      assert.strictEqual(res.body.message, 'probe failed');
      assert.ok(res.body.request_id, 'structured error includes request_id');
      assert.strictEqual(res.body.request_id, res.headers['x-request-id']);
    });
  }
});
