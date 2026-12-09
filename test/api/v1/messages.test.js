const { describe, it, mock, before, after } = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');

describe('/v1/messages', () => {
  let request;
  let app;
  let testKey;
  const execute = mock.fn(async (cmd) => ({
    stdout: cmd === 'claude'
      ? JSON.stringify({ result: 'test reply', cost_usd: 0.001 })
      : 'test reply',
    stderr: '',
    duration_ms: 10,
  }));

  before(() => {
    mock.module(path.resolve(__dirname, '../../../src/providers/base.js'), {
      namedExports: {
        execute,
        stripNonPrintable: (t) => t,
      },
    });

    mock.module('dotenv', {
      namedExports: { config: () => {} },
      defaultExport: { config: () => {} },
    });

    process.env.SHELLM_GLOBAL_RPM = '200';

    for (const key of Object.keys(require.cache)) {
      if (key.includes('/src/') || key.includes('dotenv')) {
        delete require.cache[key];
      }
    }

    const { initDb, closeDb, createClient } = require('../../../src/db');
    try { closeDb(); } catch { /* ignore */ }
    initDb(':memory:');
    const client = createClient({ name: 'test-client', rpm: 100 });
    testKey = client.rawKey;

    request = require('supertest');
    app = require('../../../src/server');
  });

  after(() => {
    const { closeDb } = require('../../../src/db');
    try { closeDb(); } catch { /* ignore */ }
  });

  // --- Success cases ---

  it('returns Anthropic response shape for single user message', async () => {
    const res = await request(app)
      .post('/v1/messages')
      .set('Authorization', `Bearer ${testKey}`)
      .send({ model: 'claude', max_tokens: 1024, messages: [{ role: 'user', content: 'hello' }] });

    assert.strictEqual(res.status, 200);
    assert.ok(res.body.id.startsWith('msg_'));
    assert.strictEqual(res.body.type, 'message');
    assert.strictEqual(res.body.role, 'assistant');
    assert.strictEqual(res.body.model, 'claude');
    assert.strictEqual(res.body.stop_reason, 'end_turn');
    assert.strictEqual(res.body.stop_sequence, null);
    assert.strictEqual(res.body.stop_details, null, 'the SDK types stop_details as nullable, never absent');
    assert.strictEqual(res.body.container, null);

    // content blocks
    assert.ok(Array.isArray(res.body.content));
    assert.strictEqual(res.body.content.length, 1);
    assert.strictEqual(res.body.content[0].type, 'text');
    assert.strictEqual(typeof res.body.content[0].text, 'string');

    // usage
    assert.ok('usage' in res.body);
    assert.ok('input_tokens' in res.body.usage);
    assert.ok('output_tokens' in res.body.usage);
  });

  it('reports both cache counters as null, not absent, when the CLI reports no usage', async () => {
    const res = await request(app)
      .post('/v1/messages')
      .set('Authorization', `Bearer ${testKey}`)
      .send({ model: 'claude', max_tokens: 1024, messages: [{ role: 'user', content: 'hello' }] });

    assert.deepStrictEqual(res.body.usage, {
      input_tokens: 0,
      cache_creation_input_tokens: null,
      cache_read_input_tokens: null,
      output_tokens: 0,
    });
  });

  it('handles system prompt (top-level) + user message', async () => {
    const res = await request(app)
      .post('/v1/messages')
      .set('Authorization', `Bearer ${testKey}`)
      .send({
        model: 'claude',
        max_tokens: 1024,
        system: 'You are helpful.',
        messages: [{ role: 'user', content: 'hello' }],
      });

    assert.strictEqual(res.status, 200);
    assert.strictEqual(res.body.type, 'message');
    assert.strictEqual(res.body.role, 'assistant');
  });

  it('handles multi-turn conversation', async () => {
    const res = await request(app)
      .post('/v1/messages')
      .set('Authorization', `Bearer ${testKey}`)
      .send({
        model: 'claude',
        max_tokens: 1024,
        messages: [
          { role: 'user', content: 'Hi' },
          { role: 'assistant', content: 'Hello!' },
          { role: 'user', content: 'How are you?' },
        ],
      });

    assert.strictEqual(res.status, 200);
    assert.strictEqual(res.body.type, 'message');
  });

  it('handles content as array of text blocks', async () => {
    const res = await request(app)
      .post('/v1/messages')
      .set('Authorization', `Bearer ${testKey}`)
      .send({
        model: 'claude',
        max_tokens: 1024,
        messages: [{
          role: 'user',
          content: [
            { type: 'text', text: 'Hello' },
            { type: 'text', text: 'World' },
          ],
        }],
      });

    assert.strictEqual(res.status, 200);
    assert.strictEqual(res.body.type, 'message');
  });

  it('includes queue headers in response', async () => {
    const res = await request(app)
      .post('/v1/messages')
      .set('Authorization', `Bearer ${testKey}`)
      .send({ model: 'claude', max_tokens: 1024, messages: [{ role: 'user', content: 'hello' }] });

    assert.strictEqual(res.status, 200);
    assert.ok('x-queue-depth' in res.headers);
    assert.ok('x-queue-active' in res.headers);
  });

  // --- Validation errors ---

  it('rejects empty body and non-object JSON with 400 instead of 500', async () => {
    const noContentType = await request(app)
      .post('/v1/messages')
      .set('Authorization', `Bearer ${testKey}`);
    assert.strictEqual(noContentType.status, 400);
    assert.strictEqual(noContentType.body.type, 'error');
    assert.strictEqual(noContentType.body.error.type, 'invalid_request_error');

    const emptyJson = await request(app)
      .post('/v1/messages')
      .set('Authorization', `Bearer ${testKey}`)
      .set('Content-Type', 'application/json')
      .send('');
    assert.strictEqual(emptyJson.status, 400);
    assert.strictEqual(emptyJson.body.type, 'error');
    assert.strictEqual(emptyJson.body.error.type, 'invalid_request_error');

    const arrayBody = await request(app)
      .post('/v1/messages')
      .set('Authorization', `Bearer ${testKey}`)
      .set('Content-Type', 'application/json')
      .send('[]');
    assert.strictEqual(arrayBody.status, 400);
    assert.strictEqual(arrayBody.body.type, 'error');
    assert.strictEqual(arrayBody.body.error.type, 'invalid_request_error');

    const chunkedPost = (headers, chunk) => new Promise((resolve, reject) => {
      const http = require('node:http');
      const server = http.createServer(app);
      server.listen(0, '127.0.0.1', () => {
        const { port } = server.address();
        const req = http.request({
          hostname: '127.0.0.1',
          port,
          path: '/v1/messages',
          method: 'POST',
          headers: { Authorization: `Bearer ${testKey}`, 'Transfer-Encoding': 'chunked', ...headers },
        }, (res) => {
          let raw = '';
          res.on('data', (d) => { raw += d; });
          res.on('end', () => server.close(() => resolve({ status: res.statusCode, body: JSON.parse(raw) })));
        });
        req.on('error', (err) => server.close(() => reject(err)));
        if (chunk) req.write(chunk);
        req.end();
      });
    });

    const chunkedNoJson = await chunkedPost({ 'Content-Type': 'text/plain' }, 'hello');
    assert.strictEqual(chunkedNoJson.status, 400);
    assert.strictEqual(chunkedNoJson.body.type, 'error');
    assert.strictEqual(chunkedNoJson.body.error.type, 'invalid_request_error');
    assert.match(chunkedNoJson.body.error.message, /Content-Type/);

    const chunkedEmptyJson = await chunkedPost({ 'Content-Type': 'application/json' }, '');
    assert.strictEqual(chunkedEmptyJson.status, 400);
    assert.strictEqual(chunkedEmptyJson.body.type, 'error');
    assert.strictEqual(chunkedEmptyJson.body.error.type, 'invalid_request_error');
  });

  it('rejects missing model', async () => {
    const res = await request(app)
      .post('/v1/messages')
      .set('Authorization', `Bearer ${testKey}`)
      .send({ max_tokens: 1024, messages: [{ role: 'user', content: 'hello' }] });

    assert.strictEqual(res.status, 400);
    assert.strictEqual(res.body.type, 'error');
    assert.strictEqual(res.body.error.type, 'invalid_request_error');
    assert.match(res.body.error.message, /model/);
  });

  it('rejects missing max_tokens', async () => {
    const res = await request(app)
      .post('/v1/messages')
      .set('Authorization', `Bearer ${testKey}`)
      .send({ model: 'claude', messages: [{ role: 'user', content: 'hello' }] });

    assert.strictEqual(res.status, 400);
    assert.strictEqual(res.body.type, 'error');
    assert.strictEqual(res.body.error.type, 'invalid_request_error');
    assert.match(res.body.error.message, /max_tokens/);
  });

  it('rejects invalid max_tokens', async () => {
    const res = await request(app)
      .post('/v1/messages')
      .set('Authorization', `Bearer ${testKey}`)
      .send({
        model: 'claude',
        max_tokens: -5,
        messages: [{ role: 'user', content: 'hello' }],
      });

    assert.strictEqual(res.status, 400);
    assert.match(res.body.error.message, /max_tokens/);
  });

  it('rejects missing messages', async () => {
    const res = await request(app)
      .post('/v1/messages')
      .set('Authorization', `Bearer ${testKey}`)
      .send({ model: 'claude', max_tokens: 1024 });

    assert.strictEqual(res.status, 400);
    assert.match(res.body.error.message, /messages/);
  });

  it('rejects empty messages array', async () => {
    const res = await request(app)
      .post('/v1/messages')
      .set('Authorization', `Bearer ${testKey}`)
      .send({ model: 'claude', max_tokens: 1024, messages: [] });

    assert.strictEqual(res.status, 400);
    assert.match(res.body.error.message, /messages/);
  });

  it('rejects a role the Messages API does not define', async () => {
    for (const role of ['tool', 'developer', 'bogus']) {
      const res = await request(app)
        .post('/v1/messages')
        .set('Authorization', `Bearer ${testKey}`)
        .send({ model: 'claude', max_tokens: 16, messages: [{ role, content: 'a' }, { role: 'user', content: 'b' }] });
      assert.strictEqual(res.status, 400, role);
      assert.match(res.body.error.message, /role/, role);
    }
  });

  it('rejects messages without user role', async () => {
    const res = await request(app)
      .post('/v1/messages')
      .set('Authorization', `Bearer ${testKey}`)
      .send({
        model: 'claude',
        max_tokens: 1024,
        messages: [{ role: 'assistant', content: 'test' }],
      });

    assert.strictEqual(res.status, 400);
    assert.match(res.body.error.message, /user/);
  });

  for (const [label, content] of [['an empty string', ''], ['no blocks', []], ['only empty text blocks', [{ type: 'text', text: '' }]]]) {
    it(`rejects a user message with ${label}, before any CLI runs`, async () => {
      const res = await request(app)
        .post('/v1/messages')
        .set('Authorization', `Bearer ${testKey}`)
        .send({ model: 'claude', max_tokens: 1024, messages: [{ role: 'user', content: 'hi' }, { role: 'assistant', content: 'Hi.' }, { role: 'user', content }] });

      assert.strictEqual(res.status, 400);
      assert.strictEqual(res.body.error.type, 'invalid_request_error');
      assert.match(res.body.error.message, /^messages\.2: user messages must have non-empty content/);
    });
  }

  it('rejects a conversation ending in an assistant message, as every current model does', async () => {
    const res = await request(app)
      .post('/v1/messages')
      .set('Authorization', `Bearer ${testKey}`)
      .send({ model: 'claude', max_tokens: 1024, messages: [{ role: 'user', content: 'List three colors as JSON.' }, { role: 'assistant', content: '[' }] });

    assert.strictEqual(res.status, 400);
    assert.match(res.body.error.message, /prefill/);
  });

  it('accepts an empty assistant turn in the middle of a conversation', async () => {
    const res = await request(app)
      .post('/v1/messages')
      .set('Authorization', `Bearer ${testKey}`)
      .send({ model: 'claude', max_tokens: 1024, messages: [{ role: 'user', content: 'hi' }, { role: 'assistant', content: '' }, { role: 'user', content: 'hello?' }] });

    assert.strictEqual(res.status, 200);
  });

  describe('output_config', () => {
    const SCHEMA = { type: 'object', properties: { color: { type: 'string' } }, required: ['color'], additionalProperties: false };
    const send = (output_config) => request(app)
      .post('/v1/messages')
      .set('Authorization', `Bearer ${testKey}`)
      .send({ model: 'claude', max_tokens: 1024, messages: [{ role: 'user', content: 'One primary color.' }], output_config });
    const lastArgs = () => execute.mock.calls.at(-1).arguments[1];

    it('answers format with the structured output the CLI validated, as the text block', async () => {
      execute.mock.mockImplementationOnce(async () => ({
        stdout: JSON.stringify({ result: '', structured_output: { color: 'red' } }),
        stderr: '',
        duration_ms: 10,
      }));

      const res = await send({ format: { type: 'json_schema', schema: SCHEMA } });

      assert.strictEqual(res.status, 200);
      assert.deepStrictEqual(JSON.parse(res.body.content[0].text), { color: 'red' });
      const args = lastArgs();
      assert.deepStrictEqual(JSON.parse(args[args.indexOf('--json-schema') + 1]), SCHEMA);
    });

    it('fails a format the CLI answered without structured output, instead of passing prose off as JSON', async () => {
      const res = await send({ format: { type: 'json_schema', schema: SCHEMA } });
      assert.strictEqual(res.status, 502);
    });

    it('passes effort to the CLI', async () => {
      const res = await send({ effort: 'xhigh' });

      assert.strictEqual(res.status, 200);
      const args = lastArgs();
      assert.strictEqual(args[args.indexOf('--effort') + 1], 'xhigh');
      assert.ok(!args.includes('--json-schema'), 'effort alone asks for no schema');
    });

    for (const [label, outputConfig, field] of [
      ['an effort the API does not have', { effort: 'minimal' }, 'output_config.effort'],
      ['a format that is not json_schema', { format: { type: 'json_object' } }, 'output_config.format'],
      ['a format without a schema', { format: { type: 'json_schema' } }, 'output_config.format'],
      ['a schema past the argv limit', { format: { type: 'json_schema', schema: { type: 'object', description: 'x'.repeat(101 * 1024) } } }, 'output_config.format.schema'],
      ['a value that is not an object', 'json', 'output_config'],
    ]) {
      it(`rejects ${label} before any CLI runs`, async () => {
        const calls = execute.mock.callCount();
        const res = await send(outputConfig);

        assert.strictEqual(res.status, 400);
        assert.ok(res.body.error.message.includes(`"${field}"`), res.body.error.message);
        assert.strictEqual(execute.mock.callCount(), calls);
      });
    }
  });

  it('rejects unknown model', async () => {
    const res = await request(app)
      .post('/v1/messages')
      .set('Authorization', `Bearer ${testKey}`)
      .send({
        model: 'gpt-4',
        max_tokens: 1024,
        messages: [{ role: 'user', content: 'hello' }],
      });

    assert.strictEqual(res.status, 400);
    assert.match(res.body.error.message, /Unknown model/);
  });

  it('accepts stream: true and returns SSE content-type', async () => {
    const res = await request(app)
      .post('/v1/messages')
      .set('Authorization', `Bearer ${testKey}`)
      .send({
        model: 'claude',
        max_tokens: 1024,
        stream: true,
        messages: [{ role: 'user', content: 'hello' }],
      });

    // Stream is accepted (not rejected); response uses SSE
    assert.strictEqual(res.status, 200);
    assert.ok(res.headers['content-type'].includes('text/event-stream'));
  });

  it('rejects non-text content block', async () => {
    const res = await request(app)
      .post('/v1/messages')
      .set('Authorization', `Bearer ${testKey}`)
      .send({
        model: 'claude',
        max_tokens: 1024,
        messages: [{
          role: 'user',
          content: [{ type: 'image', source: { type: 'base64', data: 'abc' } }],
        }],
      });

    assert.strictEqual(res.status, 400);
    assert.match(res.body.error.message, /text/);
  });

  it('bounds a prompt by the body limit, not by a character count', async () => {
    const send = (content) => request(app)
      .post('/v1/messages')
      .set('Authorization', `Bearer ${testKey}`)
      .send({ model: 'claude', max_tokens: 1024, messages: [{ role: 'user', content }] });

    assert.strictEqual((await send('a'.repeat(100_000))).status, 200, 'twice the old 50,000-character cap');
    assert.strictEqual((await send('a'.repeat(300_000))).status, 413, 'past the 256 kB body limit');
  });

  // --- Temperature / top_p validation ---

  it('rejects temperature above 1', async () => {
    const res = await request(app)
      .post('/v1/messages')
      .set('Authorization', `Bearer ${testKey}`)
      .send({
        model: 'claude',
        max_tokens: 1024,
        temperature: 1.5,
        messages: [{ role: 'user', content: 'hello' }],
      });
    assert.strictEqual(res.status, 400);
    assert.match(res.body.error.message, /temperature/);
  });

  it('rejects negative temperature', async () => {
    const res = await request(app)
      .post('/v1/messages')
      .set('Authorization', `Bearer ${testKey}`)
      .send({
        model: 'claude',
        max_tokens: 1024,
        temperature: -0.1,
        messages: [{ role: 'user', content: 'hello' }],
      });
    assert.strictEqual(res.status, 400);
    assert.match(res.body.error.message, /temperature/);
  });

  it('accepts valid temperature', async () => {
    const res = await request(app)
      .post('/v1/messages')
      .set('Authorization', `Bearer ${testKey}`)
      .send({
        model: 'claude',
        max_tokens: 1024,
        temperature: 0.7,
        messages: [{ role: 'user', content: 'hello' }],
      });
    assert.strictEqual(res.status, 200);
  });

  it('rejects top_p above 1', async () => {
    const res = await request(app)
      .post('/v1/messages')
      .set('Authorization', `Bearer ${testKey}`)
      .send({
        model: 'claude',
        max_tokens: 1024,
        top_p: 1.5,
        messages: [{ role: 'user', content: 'hello' }],
      });
    assert.strictEqual(res.status, 400);
    assert.match(res.body.error.message, /top_p/);
  });

  it('accepts valid top_p', async () => {
    const res = await request(app)
      .post('/v1/messages')
      .set('Authorization', `Bearer ${testKey}`)
      .send({
        model: 'claude',
        max_tokens: 1024,
        top_p: 0.9,
        messages: [{ role: 'user', content: 'hello' }],
      });
    assert.strictEqual(res.status, 200);
  });

  // --- System as array of text blocks ---

  it('accepts system as array of text blocks', async () => {
    const res = await request(app)
      .post('/v1/messages')
      .set('Authorization', `Bearer ${testKey}`)
      .send({
        model: 'claude',
        max_tokens: 1024,
        system: [{ type: 'text', text: 'Be helpful.' }],
        messages: [{ role: 'user', content: 'hello' }],
      });
    assert.strictEqual(res.status, 200);
    assert.strictEqual(res.body.type, 'message');
  });

  it('accepts system as array with multiple blocks', async () => {
    const res = await request(app)
      .post('/v1/messages')
      .set('Authorization', `Bearer ${testKey}`)
      .send({
        model: 'claude',
        max_tokens: 1024,
        system: [
          { type: 'text', text: 'Be helpful.' },
          { type: 'text', text: 'Be concise.' },
        ],
        messages: [{ role: 'user', content: 'hello' }],
      });
    assert.strictEqual(res.status, 200);
    assert.strictEqual(res.body.type, 'message');
  });

  it('rejects system array with non-text block', async () => {
    const res = await request(app)
      .post('/v1/messages')
      .set('Authorization', `Bearer ${testKey}`)
      .send({
        model: 'claude',
        max_tokens: 1024,
        system: [{ type: 'image', source: {} }],
        messages: [{ role: 'user', content: 'hello' }],
      });
    assert.strictEqual(res.status, 400);
    assert.match(res.body.error.message, /system/);
  });

  // --- Extra fields passthrough ---

  it('ignores metadata field', async () => {
    const res = await request(app)
      .post('/v1/messages')
      .set('Authorization', `Bearer ${testKey}`)
      .send({
        model: 'claude',
        max_tokens: 1024,
        metadata: { user_id: 'abc' },
        messages: [{ role: 'user', content: 'hello' }],
      });
    assert.strictEqual(res.status, 200);
  });

  it('ignores top_k field', async () => {
    const res = await request(app)
      .post('/v1/messages')
      .set('Authorization', `Bearer ${testKey}`)
      .send({
        model: 'claude',
        max_tokens: 1024,
        top_k: 10,
        messages: [{ role: 'user', content: 'hello' }],
      });
    assert.strictEqual(res.status, 200);
  });

  // --- tool use is refused, never dropped ---

  const TOOL = { name: 'get_weather', description: 'Get weather', input_schema: { type: 'object' } };

  function sendMessages(body) {
    return request(app)
      .post('/v1/messages')
      .set('Authorization', `Bearer ${testKey}`)
      .send({ model: 'claude', max_tokens: 1024, messages: [{ role: 'user', content: 'hello' }], ...body });
  }

  it('refuses tools with an Anthropic 400 that names function calling', async () => {
    const res = await sendMessages({ tools: [TOOL] });

    assert.strictEqual(res.status, 400);
    assert.strictEqual(res.body.type, 'error');
    assert.deepStrictEqual(Object.keys(res.body.error).sort(), ['message', 'type']);
    assert.strictEqual(res.body.error.type, 'invalid_request_error');
    assert.match(res.body.error.message, /Function calling is not supported yet/);
  });

  it('refuses tools on a streaming request before any stream opens', async () => {
    const res = await sendMessages({ stream: true, tools: [TOOL] });

    assert.strictEqual(res.status, 400);
    assert.match(res.headers['content-type'], /application\/json/);
    assert.strictEqual(res.body.error.type, 'invalid_request_error');
  });

  it('refuses a tool_choice that forces a call', async () => {
    for (const choice of [{ type: 'any' }, { type: 'tool', name: 'get_weather' }]) {
      const res = await sendMessages({ tool_choice: choice });
      assert.strictEqual(res.status, 400, JSON.stringify(choice));
      assert.match(res.body.error.message, /tool_choice/);
    }
  });

  it('answers an empty tools list and a tool_choice that asks for no call', async () => {
    for (const extra of [{ tools: [] }, { tool_choice: { type: 'auto' } }, { tools: [], tool_choice: { type: 'none' } }]) {
      const res = await sendMessages(extra);
      assert.strictEqual(res.status, 200, JSON.stringify(extra));
      assert.strictEqual(res.body.type, 'message');
    }
  });

  // --- stop_sequences validation ---

  it('accepts stop_sequences as array of strings', async () => {
    const res = await request(app)
      .post('/v1/messages')
      .set('Authorization', `Bearer ${testKey}`)
      .send({
        model: 'claude',
        max_tokens: 1024,
        stop_sequences: ['END', 'STOP'],
        messages: [{ role: 'user', content: 'hello' }],
      });
    assert.strictEqual(res.status, 200);
  });

  it('rejects stop_sequences as non-array', async () => {
    const res = await request(app)
      .post('/v1/messages')
      .set('Authorization', `Bearer ${testKey}`)
      .send({
        model: 'claude',
        max_tokens: 1024,
        stop_sequences: 'END',
        messages: [{ role: 'user', content: 'hello' }],
      });
    assert.strictEqual(res.status, 400);
    assert.match(res.body.error.message, /stop_sequences/);
  });

  it('rejects stop_sequences with non-string element', async () => {
    const res = await request(app)
      .post('/v1/messages')
      .set('Authorization', `Bearer ${testKey}`)
      .send({
        model: 'claude',
        max_tokens: 1024,
        stop_sequences: [123],
        messages: [{ role: 'user', content: 'hello' }],
      });
    assert.strictEqual(res.status, 400);
    assert.match(res.body.error.message, /stop_sequences/);
  });

  // --- All errors use Anthropic format ---

  it('returns Anthropic error format for all errors', async () => {
    const res = await request(app)
      .post('/v1/messages')
      .set('Authorization', `Bearer ${testKey}`)
      .send({ max_tokens: 1024, messages: [{ role: 'user', content: 'hello' }] });

    assert.strictEqual(res.body.type, 'error');
    assert.ok(res.body.error);
    assert.strictEqual(typeof res.body.error.type, 'string');
    assert.strictEqual(typeof res.body.error.message, 'string');
    // Should NOT have OpenAI-style error fields
    assert.strictEqual(res.body.error.code, undefined);
    assert.strictEqual(res.body.error.param, undefined);
  });
});

describe('extractContent', () => {
  const { extractContent } = require('../../../src/api/v1/messages');

  it('returns string content as-is', () => {
    assert.strictEqual(extractContent('hello'), 'hello');
  });

  it('extracts text from single text block', () => {
    assert.strictEqual(extractContent([{ type: 'text', text: 'hello' }]), 'hello');
  });

  it('joins multiple text blocks with newline', () => {
    const result = extractContent([
      { type: 'text', text: 'hello' },
      { type: 'text', text: 'world' },
    ]);
    assert.strictEqual(result, 'hello\nworld');
  });

  it('rejects non-text block types', () => {
    const result = extractContent([{ type: 'image', source: {} }]);
    assert.ok(result.error);
    assert.match(result.error, /text/);
  });
});

describe('extractPrompt', () => {
  const { extractPrompt } = require('../../../src/api/v1/messages');

  it('extracts single user message as prompt', () => {
    const { prompt, system } = extractPrompt(
      [{ role: 'user', content: 'Hello' }],
      null
    );
    assert.strictEqual(prompt, 'Hello');
    assert.strictEqual(system, null);
  });

  it('passes through top-level system prompt', () => {
    const { prompt, system } = extractPrompt(
      [{ role: 'user', content: 'Hello' }],
      'Be helpful'
    );
    assert.strictEqual(prompt, 'Hello');
    assert.strictEqual(system, 'Be helpful');
  });

  it('formats multi-turn messages', () => {
    const { prompt } = extractPrompt(
      [
        { role: 'user', content: 'Hi' },
        { role: 'assistant', content: 'Hello!' },
        { role: 'user', content: 'How are you?' },
      ],
      null
    );
    assert.match(prompt, /user: Hi/);
    assert.match(prompt, /assistant: Hello!/);
    assert.match(prompt, /user: How are you\?/);
  });

  it('handles content as array of text blocks', () => {
    const { prompt } = extractPrompt(
      [{ role: 'user', content: [{ type: 'text', text: 'hello' }] }],
      null
    );
    assert.strictEqual(prompt, 'hello');
  });
});
