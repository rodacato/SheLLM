const { describe, it, mock, before } = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');

describe('router fallback', () => {
  let route;

  before(() => {
    // Enable fallback globally for these tests
    process.env.SHELLM_FALLBACK_ENABLED = 'true';
    process.env.CIRCUIT_BREAKER_THRESHOLD = '3';

    mock.module(path.resolve(__dirname, '../../src/providers/base.js'), {
      namedExports: {
        execute: mock.fn(async (cmd) => {
          if (cmd === 'claude') throw Object.assign(new Error('auth expired'), { stderr: 'not authenticated' });
          return { stdout: JSON.stringify({ result: 'fallback ok', model: 'test' }), stderr: '', duration_ms: 10 };
        }),
        executeStream: mock.fn(async function* () {
          yield { type: 'chunk', data: 'test' };
          yield { type: 'done', stderr: '' };
        }),
        stripNonPrintable: (t) => t,
      },
    });

    mock.module(path.resolve(__dirname, '../../src/infra/health.js'), {
      namedExports: {
        getCachedProviderStatus: mock.fn((name) => {
          if (name === 'claude') return { installed: true, authenticated: false };
          return { installed: true, authenticated: true };
        }),
        getHealthStatus: mock.fn(async () => ({ status: 'degraded' })),
      },
    });

    mock.module(path.resolve(__dirname, '../../src/db/index.js'), {
      namedExports: {
        getProviderSetting: mock.fn(() => ({ enabled: 1 })),
        getProviderSettings: mock.fn(() => []),
        initDb: mock.fn(),
        closeDb: mock.fn(),
      },
    });

    for (const key of Object.keys(require.cache)) {
      if (key.includes('/src/')) delete require.cache[key];
    }

    ({ route } = require('../../src/routing'));
  });

  it('falls back to another provider when primary is unhealthy', async () => {
    const result = await route({ model: 'claude', prompt: 'hello' });
    assert.notStrictEqual(result.provider, 'claude');
    assert.ok(result.content);
    assert.strictEqual(result.original_provider, 'claude');
  });

  it('runs the fallback provider on its own default model, not the one asked of the primary', async () => {
    const { execute } = require('../../src/providers/base.js');
    const result = await route({ model: 'claude-sonnet', prompt: 'hello' });
    assert.strictEqual(result.provider, 'codex');
    const [cmd, args] = execute.mock.calls.at(-1).arguments;
    assert.strictEqual(cmd, 'codex');
    assert.ok(!args.includes('claude-sonnet'), `codex was handed the claude model: ${args.join(' ')}`);
    assert.strictEqual(result.model, 'codex', 'the response named a model that never ran');
  });

  it('never falls back to a provider the key is not allowed to use', async () => {
    const { execute } = require('../../src/providers/base.js');
    const before = execute.mock.calls.filter((call) => call.arguments[0] === 'codex').length;
    await assert.rejects(
      () => route({ model: 'claude-sonnet', prompt: 'hello', allowedModels: ['claude-sonnet'] }),
      (err) => err.status === 503,
    );
    const after = execute.mock.calls.filter((call) => call.arguments[0] === 'codex').length;
    assert.strictEqual(after, before, 'codex ran for a key restricted to claude-sonnet');

    const allowed = await route({ model: 'claude-sonnet', prompt: 'hello', allowedModels: ['claude-sonnet', 'codex'] });
    assert.strictEqual(allowed.provider, 'codex');
  });

  it('routes directly when primary is healthy', async () => {
    const result = await route({ model: 'codex', prompt: 'hello' });
    assert.strictEqual(result.provider, 'codex');
    assert.strictEqual(result.original_provider, undefined);
  });

  it('includes original_provider when fallback occurs', async () => {
    const result = await route({ model: 'claude', prompt: 'hello' });
    assert.strictEqual(result.original_provider, 'claude');
  });

  it('throws provider_unavailable when fallback is disabled per-request', async () => {
    await assert.rejects(
      () => route({ model: 'claude', prompt: 'hello', allowFallback: false }),
      (err) => {
        assert.strictEqual(err.status, 503);
        assert.strictEqual(err.code, 'provider_unavailable');
        return true;
      }
    );
  });

  it('does not fallback on client errors (400-level)', async () => {
    // A model that doesn't exist — should be 400 not fallback
    await assert.rejects(
      () => route({ model: 'nonexistent', prompt: 'hello' }),
      (err) => {
        assert.strictEqual(err.status, 400);
        return true;
      }
    );
  });
});
