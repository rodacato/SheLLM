const { describe, it, before, after } = require('node:test');
const assert = require('node:assert/strict');

const {
  initDb, getDb, closeDb,
  createClient, listClients, updateClient, deleteClient,
  rotateClientKey, findClientByKey,
  insertRequestLog, iterateRequestLogs, pruneOldLogs, pruneExpiredKeys,
  insertAuditLog, getAuditLogs, pruneOldAuditLogs,
  getProviderSettings, getProviderSetting, setProviderEnabled, getProviderLastUsage,
  hashKey, hashKeyLegacy, generateKey, getHmacSecret,
} = require('../../src/db');

describe('db layer', () => {
  before(() => {
    initDb(':memory:');
  });

  after(() => {
    closeDb();
  });

  it('initDb creates tables', () => {
    const db = getDb();
    const tables = db.prepare("SELECT name FROM sqlite_master WHERE type='table' ORDER BY name").all();
    const names = tables.map((t) => t.name);
    assert.ok(names.includes('clients'));
    assert.ok(names.includes('request_logs'));
    assert.ok(names.includes('providers'));

  });

  it('getDb returns the cached connection', () => {
    assert.ok(getDb() !== null);
  });

  it('sets busy_timeout = 5000 on initDb', () => {
    assert.strictEqual(getDb().pragma('busy_timeout', { simple: true }), 5000);
  });

  it('does not export removed createProvider or deleteProvider helpers', () => {
    const dbExports = require('../../src/db');
    assert.strictEqual(dbExports.createProvider, undefined);
    assert.strictEqual(dbExports.deleteProvider, undefined);
  });

  describe('generateKey', () => {
    it('returns shellm- prefix + 32 hex chars', () => {
      const key = generateKey();
      assert.ok(key.startsWith('shellm-'));
      assert.strictEqual(key.length, 7 + 32); // "shellm-" + 32 hex
      assert.match(key.slice(7), /^[0-9a-f]{32}$/);
    });

    it('generates unique keys', () => {
      const keys = new Set(Array.from({ length: 20 }, () => generateKey()));
      assert.strictEqual(keys.size, 20);
    });
  });

  describe('hashKey', () => {
    it('returns 64 char hex without secret (legacy SHA-256)', () => {
      const hash = hashKey('shellm-abc123');
      assert.match(hash, /^[0-9a-f]{64}$/);
    });

    it('returns 64 char hex with secret (HMAC-SHA256)', () => {
      const hash = hashKey('shellm-abc123', 'test-secret');
      assert.match(hash, /^[0-9a-f]{64}$/);
    });

    it('HMAC hash differs from plain SHA-256 hash', () => {
      const plain = hashKey('shellm-abc123');
      const hmac = hashKey('shellm-abc123', 'test-secret');
      assert.notStrictEqual(plain, hmac);
    });

    it('same input + same secret produces same HMAC hash', () => {
      assert.strictEqual(
        hashKey('test-key', 'secret'),
        hashKey('test-key', 'secret'),
      );
    });

    it('different secrets produce different hashes', () => {
      assert.notStrictEqual(
        hashKey('test-key', 'secret-a'),
        hashKey('test-key', 'secret-b'),
      );
    });
  });

  describe('HMAC secret management', () => {
    it('auto-generates HMAC secret and stores in _config', () => {
      const secret = getHmacSecret();
      assert.ok(secret);
      assert.strictEqual(secret.length, 64); // 32 bytes hex

      // Stored in _config table
      const row = getDb().prepare("SELECT value FROM _config WHERE key = 'hmac_secret'").get();
      assert.ok(row);
      assert.strictEqual(row.value, secret);
    });

    it('returns cached secret on subsequent calls', () => {
      const s1 = getHmacSecret();
      const s2 = getHmacSecret();
      assert.strictEqual(s1, s2);
    });

    it('new clients use HMAC hashing', () => {
      const client = createClient({ name: 'hmac-test-client' });
      const secret = getHmacSecret();
      const expectedHash = hashKey(client.rawKey, secret);
      const row = getDb().prepare('SELECT key_hash FROM clients WHERE id = ?').get(client.id);
      assert.strictEqual(row.key_hash, expectedHash);
    });

    it('legacy SHA-256 key is found and auto-upgraded to HMAC', () => {
      // Manually insert a client with legacy SHA-256 hash
      const rawKey = generateKey();
      const legacyHash = hashKeyLegacy(rawKey);
      getDb().prepare(
        'INSERT INTO clients (name, key_hash, key_prefix, rpm) VALUES (?, ?, ?, ?)'
      ).run('legacy-client', legacyHash, rawKey.slice(0, 8), 10);

      // findClientByKey should find it via legacy fallback
      const found = findClientByKey(rawKey);
      assert.ok(found);
      assert.strictEqual(found.name, 'legacy-client');

      // Hash should now be upgraded to HMAC
      const secret = getHmacSecret();
      const expectedHmac = hashKey(rawKey, secret);
      const row = getDb().prepare('SELECT key_hash FROM clients WHERE name = ?').get('legacy-client');
      assert.strictEqual(row.key_hash, expectedHmac);
    });
  });

  describe('createClient', () => {
    it('creates a client and returns rawKey', () => {
      const client = createClient({ name: 'test-app' });
      assert.strictEqual(client.name, 'test-app');
      assert.ok(client.rawKey.startsWith('shellm-'));
      assert.strictEqual(client.key_prefix, client.rawKey.slice(0, 8));
      assert.strictEqual(client.key_suffix, client.rawKey.slice(-4));
      assert.strictEqual(client.rpm, 10);
      assert.strictEqual(client.models, null);
      assert.strictEqual(client.active, 1);
      assert.ok(client.created_at);
      assert.ok(client.id);
    });

    it('creates a client with custom rpm and models', () => {
      const client = createClient({ name: 'custom-app', rpm: 20, models: ['claude', 'codex'] });
      assert.strictEqual(client.rpm, 20);
      assert.deepStrictEqual(client.models, ['claude', 'codex']);
    });

    it('rejects duplicate name', () => {
      assert.throws(() => createClient({ name: 'test-app' }), /UNIQUE/);
    });
  });

  describe('listClients', () => {
    it('returns all clients without key_hash', () => {
      const clients = listClients();
      assert.ok(clients.length >= 2);
      for (const c of clients) {
        assert.ok('id' in c);
        assert.ok('name' in c);
        assert.ok('key_prefix' in c);
        assert.ok(!('key_hash' in c));
        assert.ok(!('rawKey' in c));
      }
    });
  });

  describe('findClientByKey', () => {
    it('finds client by raw key', () => {
      const created = createClient({ name: 'find-me' });
      const found = findClientByKey(created.rawKey);
      assert.ok(found);
      assert.strictEqual(found.name, 'find-me');
      assert.strictEqual(found.id, created.id);
    });

    it('returns null for unknown key', () => {
      assert.strictEqual(findClientByKey('shellm-nonexistent'), null);
    });
  });

  describe('updateClient', () => {
    it('updates rpm', () => {
      const client = createClient({ name: 'update-rpm' });
      const updated = updateClient(client.id, { rpm: 50 });
      assert.strictEqual(updated.rpm, 50);
      assert.strictEqual(updated.name, 'update-rpm');
    });

    it('updates active status', () => {
      const client = createClient({ name: 'update-active' });
      const updated = updateClient(client.id, { active: 0 });
      assert.strictEqual(updated.active, 0);
    });

    it('updates models', () => {
      const client = createClient({ name: 'update-models' });
      const updated = updateClient(client.id, { models: ['claude'] });
      assert.deepStrictEqual(updated.models, ['claude']);
    });

    it('returns null for no fields', () => {
      const client = createClient({ name: 'update-none' });
      assert.strictEqual(updateClient(client.id, {}), null);
    });

    it('returns null for non-existent id', () => {
      assert.strictEqual(updateClient(99999, { rpm: 5 }), null);
    });
  });

  describe('findClientByKey expiry', () => {
    // The dashboard sends toISOString(), so the stored value already ends in Z.
    it('refuses a key whose ISO expiry has passed', () => {
      const past = new Date(Date.now() - 60_000).toISOString();
      const client = createClient({ name: 'iso-expired', expires_at: past });
      assert.strictEqual(findClientByKey(client.rawKey), null);
    });

    it('accepts a key whose ISO expiry is in the future', () => {
      const future = new Date(Date.now() + 3_600_000).toISOString();
      const client = createClient({ name: 'iso-future', expires_at: future });
      assert.ok(findClientByKey(client.rawKey));
    });

    it('refuses a key whose zoneless expiry has passed', () => {
      const client = createClient({ name: 'naive-expired', expires_at: '2020-01-01 00:00:00' });
      assert.strictEqual(findClientByKey(client.rawKey), null);
    });
  });

  describe('deleteClient', () => {
    it('deletes existing client', () => {
      const client = createClient({ name: 'delete-me' });
      assert.strictEqual(deleteClient(client.id), true);
      assert.strictEqual(findClientByKey(client.rawKey), null);
    });

    it('returns false for non-existent id', () => {
      assert.strictEqual(deleteClient(99999), false);
    });
  });

  describe('what a key leaves behind', () => {
    it('stores no more of the key than its first 8 and last 4 characters', () => {
      const client = createClient({ name: 'leaves-little' });
      const middle = client.rawKey.slice(8, -4);
      const row = getDb().prepare('SELECT * FROM clients WHERE id = ?').get(client.id);
      for (const [column, value] of Object.entries(row)) {
        assert.ok(!String(value).includes(middle.slice(0, 10)), `${column} holds part of the secret`);
      }
    });

    it('lists a key from before the suffix without one', () => {
      getDb().prepare('INSERT INTO clients (name, key_hash, key_prefix, rpm) VALUES (?, ?, ?, ?)')
        .run('from-before', 'not-a-real-hash', 'shellm-a', 10);
      assert.strictEqual(listClients().find((c) => c.name === 'from-before').key_suffix, null);
    });
  });

  describe('rotateClientKey', () => {
    it('rotates key and returns new rawKey', () => {
      const client = createClient({ name: 'rotate-me' });
      const oldKey = client.rawKey;
      const rotated = rotateClientKey(client.id);

      assert.ok(rotated.rawKey.startsWith('shellm-'));
      assert.notStrictEqual(rotated.rawKey, oldKey);
      assert.strictEqual(rotated.key_prefix, rotated.rawKey.slice(0, 8));
      assert.strictEqual(rotated.key_suffix, rotated.rawKey.slice(-4));
      assert.strictEqual(listClients().find((c) => c.id === client.id).key_suffix, rotated.key_suffix,
        'the list kept the suffix of the key that no longer works');

      // Old key no longer works
      assert.strictEqual(findClientByKey(oldKey), null);
      // New key works
      assert.ok(findClientByKey(rotated.rawKey));
    });

    it('returns null for non-existent id', () => {
      assert.strictEqual(rotateClientKey(99999), null);
    });
  });

  describe('pruneExpiredKeys', () => {
    it('marks expired keys as inactive', () => {
      const client = createClient({ name: 'expired-client', expires_at: '2020-01-01T00:00:00' });
      // Manually ensure active
      getDb().prepare('UPDATE clients SET active = 1 WHERE id = ?').run(client.id);
      pruneExpiredKeys();
      const row = getDb().prepare('SELECT active FROM clients WHERE id = ?').get(client.id);
      assert.strictEqual(row.active, 0);
    });

    it('marks a key inactive when its ISO expiry passed earlier the same day', () => {
      const past = new Date(Date.now() - 1_000).toISOString();
      const client = createClient({ name: 'iso-expired-today', expires_at: past });
      pruneExpiredKeys();
      const row = getDb().prepare('SELECT active FROM clients WHERE id = ?').get(client.id);
      assert.strictEqual(row.active, 0);
    });

    it('does not touch keys with future expiration', () => {
      const client = createClient({ name: 'future-client', expires_at: '2099-01-01T00:00:00' });
      pruneExpiredKeys();
      const row = getDb().prepare('SELECT active FROM clients WHERE id = ?').get(client.id);
      assert.strictEqual(row.active, 1);
    });

    it('does not touch keys with no expiration', () => {
      const client = createClient({ name: 'no-expire-client' });
      pruneExpiredKeys();
      const row = getDb().prepare('SELECT active FROM clients WHERE id = ?').get(client.id);
      assert.strictEqual(row.active, 1);
    });
  });

  describe('request logs', () => {
    it('insertRequestLog inserts a log entry', () => {
      insertRequestLog({
        request_id: 'req-1',
        client_name: 'test-app',
        provider: 'claude',
        model: 'claude',
        status: 200,
        duration_ms: 1500,
        queued_ms: 100,
        tokens: 500,
        cost_usd: 0.005,
      });

      const row = getDb().prepare('SELECT * FROM request_logs WHERE request_id = ?').get('req-1');
      assert.ok(row);
      assert.strictEqual(row.client_name, 'test-app');
      assert.strictEqual(row.provider, 'claude');
      assert.strictEqual(row.status, 200);
      assert.strictEqual(row.duration_ms, 1500);
      assert.strictEqual(row.tokens, 500);
    });

    it('insertRequestLog handles null fields', () => {
      insertRequestLog({
        request_id: 'req-2',
        client_name: null,
        provider: null,
        model: 'codex',
        status: 400,
        duration_ms: 5,
        queued_ms: null,
        tokens: null,
        cost_usd: null,
      });

      const row = getDb().prepare('SELECT * FROM request_logs WHERE request_id = ?').get('req-2');
      assert.ok(row);
      assert.strictEqual(row.client_name, null);
      assert.strictEqual(row.tokens, null);
    });

    it('pruneOldLogs removes entries older than N days', () => {
      // Insert an old log manually
      getDb().prepare(`
        INSERT INTO request_logs (request_id, status, created_at)
        VALUES ('old-req', 200, datetime('now', '-60 days'))
      `).run();

      const before = getDb().prepare("SELECT COUNT(*) as count FROM request_logs WHERE request_id = 'old-req'").get();
      assert.strictEqual(before.count, 1);

      pruneOldLogs(30);

      const after = getDb().prepare("SELECT COUNT(*) as count FROM request_logs WHERE request_id = 'old-req'").get();
      assert.strictEqual(after.count, 0);
    });

    it('iterateRequestLogs streams matching rows without buffering all rows in memory', () => {
      const { rows, error } = iterateRequestLogs({ provider: 'claude' });
      assert.strictEqual(error, undefined);
      assert.strictEqual(typeof rows[Symbol.iterator], 'function');
      assert.strictEqual(typeof rows.next, 'function', 'expected a lazy SQLite statement iterator');

      const collected = [...rows];
      assert.ok(collected.length >= 1);
      assert.ok(collected.every((row) => row.provider === 'claude'));
    });

    it('pruneOldAuditLogs removes old audit entries and keeps recent ones', () => {
      insertAuditLog({ action: 'created', resource: 'key', resource_id: 'recent-audit' });
      getDb().prepare(`
        INSERT INTO admin_audit_logs (action, resource, resource_id, created_at)
        VALUES ('deleted', 'key', 'stale-audit', datetime('now', '-120 days'))
      `).run();

      const deleted = pruneOldAuditLogs(90);
      assert.ok(deleted >= 1);
      assert.strictEqual(getAuditLogs({ resource_id: 'stale-audit' }).length, 0);
      assert.strictEqual(getAuditLogs({ resource_id: 'recent-audit' }).length, 1);
    });
  });

  describe('provider_settings', () => {
    it('seeds default providers on initDb', () => {
      const settings = getProviderSettings();
      assert.ok(settings.length >= 2);
      const names = settings.map((s) => s.name);
      assert.ok(names.includes('claude'));
      assert.ok(names.includes('codex'));
      assert.ok(!names.includes('gemini'), 'gemini was removed');
      assert.ok(!names.includes('cerebras'), 'cerebras was removed');
      for (const s of settings) {
        assert.strictEqual(s.enabled, 1);
      }
    });

    it('getProviderSetting returns a single provider', () => {
      const setting = getProviderSetting('claude');
      assert.ok(setting);
      assert.strictEqual(setting.name, 'claude');
      assert.strictEqual(setting.enabled, 1);
    });

    it('getProviderSetting returns null for unknown provider', () => {
      assert.strictEqual(getProviderSetting('unknown-provider'), null);
    });

    it('setProviderEnabled disables a provider', () => {
      const updated = setProviderEnabled('codex', false);
      assert.ok(updated);
      assert.strictEqual(updated.enabled, 0);
      assert.strictEqual(getProviderSetting('codex').enabled, 0);
    });

    it('setProviderEnabled re-enables a provider', () => {
      const updated = setProviderEnabled('codex', true);
      assert.ok(updated);
      assert.strictEqual(updated.enabled, 1);
    });

    it('setProviderEnabled returns null for unknown provider', () => {
      assert.strictEqual(setProviderEnabled('nonexistent', true), null);
    });

    it('getProviderLastUsage returns last usage from logs', () => {
      // We already inserted a log for claude in the request logs tests
      const usage = getProviderLastUsage();
      const claudeUsage = usage.find((u) => u.provider === 'claude');
      assert.ok(claudeUsage);
      assert.ok(claudeUsage.last_used_at);
      assert.strictEqual(claudeUsage.last_status, 200);
    });

    it('getProviderLastUsage returns empty for providers with no logs', () => {
      const usage = getProviderLastUsage();
      const codexUsage = usage.find((u) => u.provider === 'codex');
      assert.strictEqual(codexUsage, undefined);
    });
  });
});
