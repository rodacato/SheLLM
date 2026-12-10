'use strict';

const { describe, it, mock, before, beforeEach, after } = require('node:test');
const assert = require('node:assert/strict');
const EventEmitter = require('node:events');
const path = require('node:path');

function fakeRes() {
  const res = new EventEmitter();
  res.headers = {};
  res.locals = {};
  res.written = [];
  res.statusCode = 200;
  res.writableEnded = false;
  res.writableFinished = false;
  res.set = (k, v) => { res.headers[k.toLowerCase()] = v; };
  res.get = (k) => res.headers[k.toLowerCase()];
  res.status = (code) => { res.statusCode = code; return res; };
  res.json = (body) => { res.jsonBody = body; res.writableEnded = true; res.writableFinished = true; res.emit('finish'); return res; };
  res.flushHeaders = () => { res.headersFlushed = true; };
  res.write = (chunk) => { res.written.push(chunk); return true; };
  res.end = () => { res.writableEnded = true; res.writableFinished = true; res.emit('finish'); };
  return res;
}

describe('unified /v1/ dispatch, validation non-mutation, and stream edge cases', () => {
  let chatCompletionsHandler;
  let validateChat;
  let messagesHandler;
  let acquireStreamSlot;
  let releaseStreamSlot;
  let engines;
  let executeMock;
  let executeStreamMock;

  before(() => {
    process.env.MAX_STREAM_CONCURRENT = '1';

    executeMock = mock.fn(async (cmd) => {
      if (cmd === 'claude') {
        return {
          stdout: JSON.stringify({
            result: 'buffered reply',
            total_cost_usd: 0.004,
            usage: { input_tokens: 12, output_tokens: 6 },
            duration_api_ms: 42,
          }),
          stderr: '',
          duration_ms: 50,
        };
      }
      return {
        stdout: `${JSON.stringify({ type: 'item.completed', item: { type: 'agent_message', text: 'codex reply' } })}\n${JSON.stringify({ type: 'turn.completed', usage: { input_tokens: 10, output_tokens: 5 } })}\n`,
        stderr: '',
        duration_ms: 20,
      };
    });

    executeStreamMock = mock.fn(async function* () {
      yield { type: 'chunk', data: `${JSON.stringify({ type: 'stream_event', event: { type: 'content_block_delta', delta: { type: 'text_delta', text: 'ok' } } })}\n` };
      yield { type: 'chunk', data: `${JSON.stringify({ type: 'result', result: 'ok', total_cost_usd: 0.001, usage: { input_tokens: 5, output_tokens: 2 } })}\n` };
      yield { type: 'done', stderr: '' };
    });

    mock.module(path.resolve(__dirname, '../../../src/providers/base.js'), {
      namedExports: {
        execute: executeMock,
        executeStream: executeStreamMock,
        stripNonPrintable: (t) => t,
      },
    });

    mock.module(path.resolve(__dirname, '../../../src/infra/health.js'), {
      namedExports: {
        getCachedProviderStatus: mock.fn(() => ({ installed: true, authenticated: true })),
        getHealthStatus: mock.fn(async () => ({ status: 'ok' })),
      },
    });

    mock.module(path.resolve(__dirname, '../../../src/db/index.js'), {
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

    ({ chatCompletionsHandler, validate: validateChat } = require('../../../src/api/v1/chat-completions'));
    ({ messagesHandler } = require('../../../src/api/v1/messages'));
    ({ acquireStreamSlot, releaseStreamSlot, engines } = require('../../../src/routing'));
  });

  beforeEach(() => {
    executeMock.mock.resetCalls();
    executeStreamMock.mock.resetCalls();
  });

  after(() => {
    delete process.env.MAX_STREAM_CONCURRENT;
    mock.restoreAll();
  });

  it('validate(body) does not mutate req.body.messages in place', () => {
    const PNG = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAIAAACQd1PeAAAADElEQVR4nGP4z8AAAAMBAQDJ/pLvAAAAAElFTkSuQmCC';
    const contentBlocks = [
      { type: 'text', text: 'Look at this:' },
      { type: 'image_url', image_url: { url: `data:image/png;base64,${PNG}` } },
    ];
    const body = {
      model: 'claude',
      messages: [{ role: 'user', content: contentBlocks }],
    };

    const err = validateChat(body);
    assert.strictEqual(err, null);
    assert.strictEqual(body.messages[0].content, contentBlocks, 'content array must not be overwritten with a string');
    assert.strictEqual(body.messages[0].parts, undefined, 'parts property must not be attached to req.body.messages');
  });

  it('records error_code=rate_limited on stream-slot refusal for both OpenAI and Anthropic handlers', async () => {
    assert.strictEqual(acquireStreamSlot(), true);

    try {
      const openAiReq = {
        requestId: 'slot-openai',
        path: '/v1/chat/completions',
        headers: {},
        body: { model: 'claude', stream: true, messages: [{ role: 'user', content: 'hi' }] },
      };
      const openAiRes = fakeRes();
      await chatCompletionsHandler(openAiReq, openAiRes);

      assert.strictEqual(openAiRes.locals.error_code, 'rate_limited');
      assert.strictEqual(openAiRes.locals.metrics?.api_error_status, undefined);
      assert.match(openAiRes.written.join(''), /Too many concurrent streams/);

      const anthropicReq = {
        requestId: 'slot-anthropic',
        path: '/v1/messages',
        headers: {},
        body: { model: 'claude', max_tokens: 64, stream: true, messages: [{ role: 'user', content: 'hi' }] },
      };
      const anthropicRes = fakeRes();
      await messagesHandler(anthropicReq, anthropicRes);

      assert.strictEqual(anthropicRes.locals.error_code, 'rate_limited');
      assert.strictEqual(anthropicRes.locals.metrics?.api_error_status, undefined);
      assert.match(anthropicRes.written.join(''), /Too many concurrent streams/);
      assert.doesNotMatch(anthropicRes.written.join(''), /message_start/, 'must not emit message_start when stream slot refused');
    } finally {
      releaseStreamSlot();
    }
  });

  it('populates res.locals usage, cost_usd, and metrics on the !streamFn buffer-and-flush path', async () => {
    const saved = engines.claude.chatStream;
    delete engines.claude.chatStream;

    try {
      const openAiRes = fakeRes();
      await chatCompletionsHandler({
        requestId: 'buf-openai',
        path: '/v1/chat/completions',
        headers: {},
        body: {
          model: 'claude',
          stream: true,
          stream_options: { include_usage: true },
          messages: [{ role: 'user', content: 'hi' }],
        },
      }, openAiRes);

      assert.deepStrictEqual(openAiRes.locals.usage, {
        input_tokens: 12,
        output_tokens: 6,
        cache_creation_input_tokens: 0,
        cache_read_input_tokens: 0,
      });
      assert.strictEqual(openAiRes.locals.cost_usd, 0.004);
      assert.strictEqual(openAiRes.locals.metrics.api_ms, 42);

      const anthropicRes = fakeRes();
      await messagesHandler({
        requestId: 'buf-anthropic',
        path: '/v1/messages',
        headers: {},
        body: { model: 'claude', max_tokens: 64, stream: true, messages: [{ role: 'user', content: 'hi' }] },
      }, anthropicRes);

      assert.strictEqual(anthropicRes.locals.usage.input_tokens, 12);
      assert.strictEqual(anthropicRes.locals.usage.output_tokens, 6);
      assert.strictEqual(anthropicRes.locals.cost_usd, 0.004);
      assert.strictEqual(anthropicRes.locals.metrics.api_ms, 42);
    } finally {
      engines.claude.chatStream = saved;
    }
  });

  it('propagates an AbortSignal to route() and aborts it on non-streaming client disconnect', async () => {
    let seenSignal;
    let releaseExecute;
    executeMock.mock.mockImplementationOnce((_cmd, _args, opts) => new Promise((_resolve, reject) => {
      seenSignal = opts.signal;
      opts.signal.addEventListener('abort', () => {
        const err = new Error('aborted');
        err.name = 'AbortError';
        reject(err);
      }, { once: true });
      releaseExecute = () => reject(new Error('should have aborted'));
    }));

    const res = fakeRes();
    const req = {
      requestId: 'disc-nonstream',
      path: '/v1/chat/completions',
      headers: {},
      body: { model: 'claude', messages: [{ role: 'user', content: 'slow' }] },
    };

    const pending = chatCompletionsHandler(req, res);
    await new Promise((r) => setTimeout(r, 10));
    assert.ok(seenSignal, 'execute must receive an AbortSignal');
    assert.strictEqual(seenSignal.aborted, false);

    res.emit('close');
    await pending;

    assert.strictEqual(seenSignal.aborted, true);
    assert.strictEqual(res.jsonBody, undefined, 'must not write JSON to a closed response');
    void releaseExecute;
  });

  it('does not write Anthropic message_start if client disconnects while waiting in queue', async () => {
    const prevMax = process.env.MAX_CONCURRENT;
    process.env.MAX_CONCURRENT = '1';
    const { queue } = require('../../../src/routing');
    let releaseBlocker;
    const blocker = queue.enqueue(() => new Promise((r) => { releaseBlocker = r; }));

    try {
      const res = fakeRes();
      const socket = { destroyed: false };
      const req = {
        requestId: 'disc-queued-stream',
        path: '/v1/messages',
        headers: {},
        socket,
        body: { model: 'claude', max_tokens: 64, stream: true, messages: [{ role: 'user', content: 'hi' }] },
      };

      const pending = messagesHandler(req, res);
      await new Promise((r) => setTimeout(r, 10));

      assert.strictEqual(queue.pending.length, 1, 'stream request should be waiting in queue');

      // Client disconnects while queued
      socket.destroyed = true;
      res.emit('close');
      await pending;

      const output = res.written.join('');
      assert.doesNotMatch(output, /message_start/, 'must not write initial SSE events to a dead socket');
      assert.doesNotMatch(output, /content_block_start/);
      assert.doesNotMatch(output, /event: ping/);
    } finally {
      releaseBlocker();
      await blocker;
      if (prevMax === undefined) delete process.env.MAX_CONCURRENT;
      else process.env.MAX_CONCURRENT = prevMax;
    }
  });
});
