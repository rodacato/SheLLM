'use strict';

const { describe, it, mock, before, beforeEach, after } = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');

function claudeDelta(text) {
  return `${JSON.stringify({
    type: 'stream_event',
    event: { type: 'content_block_delta', delta: { type: 'text_delta', text } },
  })}\n`;
}

function claudeResult(text) {
  return `${JSON.stringify({
    type: 'result',
    result: text,
    total_cost_usd: 0.002,
    usage: { input_tokens: 10, output_tokens: 5 },
  })}\n`;
}

function codexLines(text) {
  return [
    `${JSON.stringify({ type: 'item.completed', item: { type: 'agent_message', text } })}\n`,
    `${JSON.stringify({ type: 'turn.completed', usage: { input_tokens: 20, output_tokens: 4, cached_input_tokens: 5 } })}\n`,
  ];
}

describe('routeStream fallback and lifecycle', () => {
  let routeStream;
  let engines;
  let cb;
  let claudeMode = 'ok';
  let claudeAuth = true;
  let codexAuth = true;
  let executeMock;
  let executeStreamMock;

  before(() => {
    process.env.SHELLM_FALLBACK_ENABLED = 'true';
    process.env.CIRCUIT_BREAKER_THRESHOLD = '3';

    executeMock = mock.fn(async (cmd) => {
      if (cmd === 'codex') {
        return {
          stdout: codexLines('buffered codex reply').join(''),
          stderr: '',
          duration_ms: 15,
        };
      }
      return {
        stdout: JSON.stringify({ result: 'buffered claude reply', total_cost_usd: 0.003, usage: { input_tokens: 8, output_tokens: 3 } }),
        stderr: '',
        duration_ms: 10,
      };
    });

    executeStreamMock = mock.fn(async function* (cmd) {
      if (cmd === 'claude') {
        if (claudeMode === 'fail_before_chunk') {
          const err = new Error('claude crashed before output');
          err.code = 1;
          err.stderr = 'claude boom';
          throw err;
        }
        if (claudeMode === 'fail_after_chunk') {
          yield { type: 'chunk', data: claudeDelta('partial ') };
          const err = new Error('claude crashed mid-stream');
          err.code = 1;
          err.stderr = 'mid-stream boom';
          throw err;
        }
        if (claudeMode === 'client_error') {
          const err = new Error('prompt too long');
          err.stdout = JSON.stringify({ type: 'result', is_error: true, terminal_reason: 'prompt_too_long', result: 'too long' });
          err.code = 1;
          throw err;
        }
        yield { type: 'chunk', data: claudeDelta('hello from claude') };
        yield { type: 'chunk', data: claudeResult('hello from claude') };
        yield { type: 'done', stderr: '' };
        return;
      }

      for (const line of codexLines('fallback from codex')) {
        yield { type: 'chunk', data: line };
      }
      yield { type: 'done', stderr: '' };
    });

    mock.module(path.resolve(__dirname, '../../src/providers/base.js'), {
      namedExports: {
        execute: executeMock,
        executeStream: executeStreamMock,
        stripNonPrintable: (t) => t,
      },
    });

    mock.module(path.resolve(__dirname, '../../src/infra/health.js'), {
      namedExports: {
        getCachedProviderStatus: mock.fn((name) => ({
          installed: true,
          authenticated: name === 'claude' ? claudeAuth : codexAuth,
        })),
        getHealthStatus: mock.fn(async () => ({ status: 'ok' })),
      },
    });

    mock.module(path.resolve(__dirname, '../../src/db/index.js'), {
      namedExports: {
        getProviderSetting: mock.fn(() => ({ enabled: 1 })),
        getProviderSettings: mock.fn(() => []),
        getProviders: mock.fn(() => [{ name: 'claude' }, { name: 'codex' }]),
        initDb: mock.fn(),
        closeDb: mock.fn(),
      },
    });

    for (const key of Object.keys(require.cache)) {
      if (key.includes('/src/')) delete require.cache[key];
    }

    ({ routeStream, engines } = require('../../src/routing'));
    cb = require('../../src/infra/circuit-breaker');
  });

  beforeEach(() => {
    claudeMode = 'ok';
    claudeAuth = true;
    codexAuth = true;
    cb.resetCircuit('claude');
    cb.resetCircuit('codex');
    executeMock.mock.resetCalls();
    executeStreamMock.mock.resetCalls();
  });

  after(() => {
    delete process.env.SHELLM_FALLBACK_ENABLED;
    delete process.env.CIRCUIT_BREAKER_THRESHOLD;
    mock.restoreAll();
  });

  it('falls back before the first chunk when primary fails with a provider error', async () => {
    claudeMode = 'fail_before_chunk';
    const deltas = [];
    const switched = [];
    let streamStarts = 0;

    const result = await routeStream({
      model: 'claude-sonnet',
      prompt: 'hello',
      allowFallback: true,
      onStreamStart: () => { streamStarts++; },
      onProvider: (info) => switched.push(info),
      onDelta: (text) => deltas.push(text),
    });

    assert.strictEqual(result.provider, 'codex');
    assert.strictEqual(result.model, 'codex');
    assert.strictEqual(result.original_provider, 'claude');
    assert.deepStrictEqual(deltas, ['fallback from codex']);
    assert.strictEqual(streamStarts, 1, 'initial stream envelope must only be emitted once');
    assert.deepStrictEqual(switched, [{ provider: 'codex', model: 'codex', original_provider: 'claude' }]);
    assert.strictEqual(cb.getCircuitState('claude').failures, 1);
  });

  it('never falls back mid-stream once a delta chunk has been emitted', async () => {
    claudeMode = 'fail_after_chunk';
    const deltas = [];

    await assert.rejects(
      () => routeStream({
        model: 'claude',
        prompt: 'hello',
        allowFallback: true,
        onDelta: (text) => deltas.push(text),
      }),
      (err) => err.code === 'cli_failed' && err.provider === 'claude',
    );

    assert.deepStrictEqual(deltas, ['partial ']);
    const calledCodex = executeStreamMock.mock.calls.some((c) => c.arguments[0] === 'codex');
    assert.strictEqual(calledCodex, false, 'must not invoke fallback after sending chunks');
  });

  it('skips an unauthenticated primary up front and reports original_provider on selection', async () => {
    claudeAuth = false;
    let selected;
    const deltas = [];

    const result = await routeStream({
      model: 'claude',
      prompt: 'hello',
      allowFallback: true,
      onSelected: (info) => { selected = info; },
      onDelta: (text) => deltas.push(text),
    });

    assert.deepStrictEqual(selected, { provider: 'codex', model: 'codex', original_provider: 'claude' });
    assert.strictEqual(result.provider, 'codex');
    assert.strictEqual(result.original_provider, 'claude');
    assert.deepStrictEqual(deltas, ['fallback from codex']);
  });

  it('does not fall back on a 400 client error or count it against the circuit breaker', async () => {
    claudeMode = 'client_error';

    await assert.rejects(
      () => routeStream({ model: 'claude', prompt: 'hello', allowFallback: true }),
      (err) => err.status === 400 && err.code === 'context_length_exceeded',
    );

    assert.strictEqual(cb.getCircuitState('claude').failures, 0);
    const calledCodex = executeStreamMock.mock.calls.some((c) => c.arguments[0] === 'codex');
    assert.strictEqual(calledCodex, false);
  });

  it('respects allowFallback=false and allowedModels restrictions', async () => {
    claudeMode = 'fail_before_chunk';

    await assert.rejects(
      () => routeStream({ model: 'claude', prompt: 'hello', allowFallback: false }),
      (err) => err.code === 'cli_failed',
    );
    assert.strictEqual(executeStreamMock.mock.calls.some((c) => c.arguments[0] === 'codex'), false);

    await assert.rejects(
      () => routeStream({ model: 'claude-sonnet', prompt: 'hello', allowFallback: true, allowedModels: ['claude-sonnet'] }),
      (err) => err.status === 503 && err.code === 'provider_unavailable',
    );
    assert.strictEqual(executeStreamMock.mock.calls.some((c) => c.arguments[0] === 'codex'), false);
  });

  it('populates usage, cost_usd, and metrics on the buffer-and-flush (!chatStream) path', async () => {
    const saved = engines.codex.chatStream;
    delete engines.codex.chatStream;
    let usageSeen = null;
    const deltas = [];

    try {
      const result = await routeStream({
        model: 'codex',
        prompt: 'hello',
        onUsage: (u) => { usageSeen = u; },
        onDelta: (text) => deltas.push(text),
      });

      assert.deepStrictEqual(deltas, ['buffered codex reply']);
      assert.ok(usageSeen, 'onUsage must be invoked for non-streaming providers');
      assert.strictEqual(usageSeen.usage.input_tokens, 15);
      assert.strictEqual(usageSeen.usage.output_tokens, 4);
      assert.strictEqual(usageSeen.usage.cache_read_input_tokens, 5);
      assert.ok(usageSeen.metrics.upstream_model);
      assert.strictEqual(result.usage.output_tokens, 4);
    } finally {
      engines.codex.chatStream = saved;
    }
  });

  it('does not call onStreamStart or trip circuit when aborted before starting', async () => {
    const ac = new AbortController();
    ac.abort();
    let streamStarted = false;

    await assert.rejects(
      () => routeStream({
        model: 'claude',
        prompt: 'hello',
        signal: ac.signal,
        onStreamStart: () => { streamStarted = true; },
      }),
      (err) => err.name === 'AbortError',
    );

    assert.strictEqual(streamStarted, false);
    assert.strictEqual(cb.getCircuitState('claude').failures, 0);
  });
});
