'use strict';

const { describe, it, mock, before } = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');

// An answer too long for the output cap fails the same way on every provider: it is not the
// provider's fault, so it must neither count against its circuit nor run again elsewhere.
describe('router: output over the cap', () => {
  let route;
  let execute;
  let getCircuitState;

  before(() => {
    process.env.SHELLM_FALLBACK_ENABLED = 'true';
    execute = mock.fn(async (cmd) => {
      if (cmd === 'claude') throw { code: 0, stdout: '{"type":"res', stderr: 'output passed the 1 MB cap', truncated: true };
      return { stdout: JSON.stringify({ type: 'item.completed', item: { type: 'agent_message', text: 'ok' } }), stderr: '', duration_ms: 1 };
    });
    mock.module(path.resolve(__dirname, '../../src/providers/base.js'), {
      namedExports: { execute, executeStream: mock.fn(), stripNonPrintable: (t) => t },
    });
    mock.module(path.resolve(__dirname, '../../src/infra/health.js'), {
      namedExports: {
        getCachedProviderStatus: mock.fn(() => ({ installed: true, authenticated: true })),
        getHealthStatus: mock.fn(async () => ({ status: 'ok' })),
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
    ({ getCircuitState } = require('../../src/infra/circuit-breaker'));
  });

  it('fails the request without tripping the circuit or falling back', async () => {
    await assert.rejects(() => route({ model: 'claude', prompt: 'write a lot' }), (err) => /1 MB/.test(err.stderr || err.message));
    assert.strictEqual(getCircuitState('claude').failures, 0, 'a too-long answer counted against claude');
    assert.ok(!execute.mock.calls.some((call) => call.arguments[0] === 'codex'), 'the oversized prompt ran again on codex');
  });
});
