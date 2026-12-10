'use strict';

const { describe, it, mock, before, beforeEach, after } = require('node:test');
const assert = require('node:assert/strict');
const EventEmitter = require('node:events');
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
  let messagesHandler;
  let cb;
  let claudeMode = 'ok';
  let codexMode = 'ok';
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
        if (claudeMode === 'usage_then_fail') {
          yield {
            type: 'chunk',
            data: `${JSON.stringify({
              type: 'result',
              result: '',
              total_cost_usd: 0.999,
              duration_api_ms: 777,
              usage: { input_tokens: 9999, output_tokens: 8888 },
            })}\n`,
          };
          const err = new Error('claude failed after emitting usage');
          err.code = 1;
          err.stderr = 'usage then boom';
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

      if (codexMode === 'fail_before_chunk') {
        const err = new Error('codex also failed');
        err.code = 1;
        err.stderr = 'codex boom';
        throw err;
      }
      if (codexMode === 'no_usage') {
        yield { type: 'chunk', data: `${JSON.stringify({ type: 'item.completed', item: { type: 'agent_message', text: 'codex no usage' } })}\n` };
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
    ({ messagesHandler } = require('../../src/api/v1/messages'));
    cb = require('../../src/infra/circuit-breaker');
  });

  beforeEach(() => {
    claudeMode = 'ok';
    codexMode = 'ok';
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
    const started = [];
    const runningAs = [];
    const { queue } = require('../../src/infra/queue');

    const result = await routeStream({
      model: 'claude-sonnet',
      prompt: 'hello',
      allowFallback: true,
      onStreamStart: (info) => started.push(info),
      onProvider: (info) => switched.push(info),
      onDelta: (text) => {
        deltas.push(text);
        runningAs.push(queue.inFlight.map(({ provider, model }) => ({ provider, model })));
      },
    });

    assert.strictEqual(result.provider, 'codex');
    assert.strictEqual(result.model, 'codex');
    assert.strictEqual(result.original_provider, 'claude');
    assert.deepStrictEqual(deltas, ['fallback from codex']);
    assert.deepStrictEqual(started, [{ provider: 'codex', model: 'codex' }], 'onStreamStart must receive the winning fallback provider/model');
    assert.deepStrictEqual(switched, [{ provider: 'codex', model: 'codex', original_provider: 'claude' }]);
    assert.deepStrictEqual(runningAs, [[{ provider: 'codex', model: 'codex' }]], 'the queue reports the provider actually running');
    assert.strictEqual(cb.getCircuitState('claude').failures, 1);
  });

  it('never calls onStreamStart when every candidate fails before emitting a delta', async () => {
    claudeMode = 'fail_before_chunk';
    codexMode = 'fail_before_chunk';
    let streamStarts = 0;

    await assert.rejects(
      () => routeStream({
        model: 'claude-sonnet',
        prompt: 'hello',
        allowFallback: true,
        onStreamStart: () => { streamStarts++; },
      }),
      (err) => err.status === 503 && err.code === 'provider_unavailable',
    );

    assert.strictEqual(streamStarts, 0, 'must not open stream envelope if no candidate emitted content');
  });

  it('clears stale usage, cost, and metrics from a failed primary before running fallback', async () => {
    claudeMode = 'usage_then_fail';
    codexMode = 'no_usage';
    const deltas = [];

    const result = await routeStream({
      model: 'claude-sonnet',
      prompt: 'hello',
      allowFallback: true,
      onDelta: (text) => deltas.push(text),
    });

    assert.strictEqual(result.provider, 'codex');
    assert.deepStrictEqual(deltas, ['codex no usage']);
    assert.strictEqual(result.usage, undefined, 'failed primary usage must not leak into fallback result');
    assert.strictEqual(result.cost_usd, undefined, 'failed primary cost_usd must not leak into fallback result');
    assert.strictEqual(result.metrics, undefined, 'failed primary metrics must not leak into fallback result');

    // Also verify when fallback reports its own usage, only fallback usage is returned
    cb.resetCircuit('claude');
    cb.resetCircuit('codex');
    claudeMode = 'usage_then_fail';
    codexMode = 'ok';
    const resultWithUsage = await routeStream({
      model: 'claude-sonnet',
      prompt: 'hello',
      allowFallback: true,
    });
    assert.strictEqual(resultWithUsage.provider, 'codex');
    assert.strictEqual(resultWithUsage.cost_usd, null);
    assert.strictEqual(resultWithUsage.usage.input_tokens, 15);
    assert.strictEqual(resultWithUsage.usage.output_tokens, 4);
    assert.strictEqual(resultWithUsage.metrics.api_ms, undefined);
  });

  it('Anthropic streaming fallback emits message_start with the winning model and clears stale res.locals', async () => {
    claudeMode = 'usage_then_fail';
    codexMode = 'no_usage';

    const res = new EventEmitter();
    res.headers = {};
    res.locals = {};
    res.written = [];
    res.statusCode = 200;
    res.writableEnded = false;
    res.writableFinished = false;
    res.set = (k, v) => { res.headers[k.toLowerCase()] = v; };
    res.get = (k) => res.headers[k.toLowerCase()];
    res.flushHeaders = () => {};
    res.write = (chunk) => { res.written.push(chunk); return true; };
    res.end = () => { res.writableEnded = true; res.writableFinished = true; res.emit('finish'); };

    await messagesHandler({
      requestId: 'fallback-anthropic',
      path: '/v1/messages',
      headers: {},
      body: { model: 'claude-sonnet', max_tokens: 64, stream: true, messages: [{ role: 'user', content: 'hi' }] },
    }, res);

    const output = res.written.join('');
    const startMatch = output.match(/event: message_start\ndata: (.+)\n\n/);
    assert.ok(startMatch, 'message_start must be emitted');
    const startPayload = JSON.parse(startMatch[1]);
    assert.strictEqual(startPayload.message.model, 'codex', 'message_start must name the winning fallback model');
    assert.strictEqual(res.locals.provider, 'codex');
    assert.strictEqual(res.locals.usage, null, 'stale usage from failed primary must be cleared');
    assert.strictEqual(res.locals.cost_usd, null, 'stale cost_usd from failed primary must be cleared');
    assert.strictEqual(res.locals.metrics, null, 'stale metrics from failed primary must be cleared');
    assert.strictEqual(res.locals.cost_estimate_usd, null, 'stale cost_estimate_usd from failed primary must be cleared');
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
