const { describe, it, mock, before } = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');

describe('health', () => {
  let getHealthStatus;
  let resetHealthCache;
  let mockExecute;

  before(() => {
    mockExecute = mock.fn(async () => ({
      stdout: 'v1.0.0',
      stderr: '',
      duration_ms: 10,
    }));

    mock.module(path.resolve(__dirname, '../../src/providers/base.js'), {
      namedExports: { execute: mockExecute, stripNonPrintable: (t) => t },
    });


    // Clear cached modules so they pick up the mock
    for (const key of Object.keys(require.cache)) {
      if (key.includes('src/providers/') || key.includes('src/routing') || key.includes('src/infra/')) {
        delete require.cache[key];
      }
    }

    ({ getHealthStatus, resetHealthCache } = require('../../src/infra/health'));
  });

  it('returns correct shape with provider statuses', async () => {
    const status = await getHealthStatus();
    assert.strictEqual(status.status, 'ok');
    assert.ok(status.providers.claude);
    assert.ok(status.providers.codex);
    assert.ok(status.providers.codex);

    // Each provider has installed and authenticated
    for (const [, p] of Object.entries(status.providers)) {
      assert.strictEqual(typeof p.installed, 'boolean');
      assert.ok([true, false, null].includes(p.authenticated), 'authenticated is a verdict or an honest unknown');
    }

    assert.ok(status.queue);
    assert.strictEqual(typeof status.queue.pending, 'number');
    assert.strictEqual(typeof status.uptime_seconds, 'number');
  });

  it('returns cached result on second call', async () => {
    const callsBefore = mockExecute.mock.callCount();
    const status = await getHealthStatus();
    const callsAfter = mockExecute.mock.callCount();

    // Second call should use cache (no new execute calls)
    assert.strictEqual(callsAfter, callsBefore);
    assert.strictEqual(status.status, 'ok');
  });

  it('coalesces concurrent getHealthStatus calls on cache miss into a single probe', async () => {
    resetHealthCache();
    const callsBefore = mockExecute.mock.callCount();

    // Launch 5 concurrent callers while the cache is cold
    const results = await Promise.all([
      getHealthStatus(),
      getHealthStatus(),
      getHealthStatus(),
      getHealthStatus(),
      getHealthStatus(),
    ]);
    const callsDuring = mockExecute.mock.callCount() - callsBefore;

    for (const res of results) {
      assert.strictEqual(res.status, 'ok');
      assert.ok(res.providers.claude);
      assert.ok(res.providers.codex);
    }
    // 2 providers (claude + codex) probed once total, not 5 × 2 = 10 times (versions are already cached)
    assert.strictEqual(callsDuring, 2, `expected 1 probe per provider across 5 concurrent callers, got ${callsDuring}`);

    // Subsequent reset clears inflight cleanly and triggers a fresh probe
    resetHealthCache();
    const callsBeforeSecond = mockExecute.mock.callCount();
    await getHealthStatus();
    assert.strictEqual(mockExecute.mock.callCount() - callsBeforeSecond, 2);
  });
});
