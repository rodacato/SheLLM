const { route, resolveProvider, selectProvider, queue, acquireStreamSlot, releaseStreamSlot } = require('../../routing');
const { jobFor } = require('../../infra/queue');
const { anthropicCacheUsage, anthropicUsage } = require('./usage');
const { wantsLongContext } = require('./betas');
const { refuseAnthropicTools } = require('./function-calling');
const { MAX_SCHEMA_BYTES } = require('./chat-completions');
const { sanitize } = require('../../middleware/sanitize');
const { invalidRequest, rateLimited, isClientError, fromCatchable, keepProviderLimit, recordErrorCode, sendAnthropicError } = require('../../errors');
const { recordSuccess, recordFailure, holdsProbe, releaseProbe } = require('../../infra/circuit-breaker');
const { initSSE, announceQueued, keepAlive } = require('../../lib/sse');
const { shellmMeta } = require('../../lib/shellm-meta');
const { estimateFor } = require('../../infra/model-prices');
const {
  sendMessageStart, sendContentBlockStart, sendPing, sendContentBlockDelta,
  sendContentBlockStop, sendMessageDelta, sendMessageStop, sendStreamError,
} = require('../../lib/sse-anthropic');

/**
 * Normalize Anthropic content to a plain string.
 * Content can be a string or an array of content blocks.
 * Only text blocks are supported; rejects image/tool_use/etc.
 */
function extractContent(content) {
  if (typeof content === 'string') return content;

  if (!Array.isArray(content)) {
    return { error: 'content must be a string or array of content blocks' };
  }

  const parts = [];
  for (let i = 0; i < content.length; i++) {
    const block = content[i];
    if (!block || typeof block !== 'object') {
      return { error: `content[${i}] must be an object` };
    }
    if (block.type !== 'text') {
      return { error: `content[${i}]: only "text" content blocks are supported, got "${block.type}"` };
    }
    if (typeof block.text !== 'string') {
      return { error: `content[${i}].text must be a string` };
    }
    parts.push(block.text);
  }

  return parts.join('\n');
}

/**
 * Convert Anthropic messages + optional top-level system to { prompt, system }.
 * - system comes from the top-level param (not in messages array)
 * - Single user message: content used directly as prompt
 * - Multi-turn: messages formatted as "role: content\n" pairs
 */
function extractPrompt(messages, system) {
  const normalized = [];
  for (const msg of messages) {
    const text = extractContent(msg.content);
    if (typeof text === 'object' && text.error) return text;
    normalized.push({ role: msg.role, content: text });
  }

  let prompt;
  if (normalized.length === 1 && normalized[0].role === 'user') {
    prompt = normalized[0].content;
  } else {
    prompt = normalized.map((m) => `${m.role}: ${m.content}`).join('\n');
  }

  return { prompt, system: system || null };
}

const EFFORTS = ['low', 'medium', 'high', 'xhigh', 'max'];

function isPlainObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function validateOutputConfig(outputConfig) {
  if (!isPlainObject(outputConfig)) return invalidRequest('Field "output_config" must be an object');
  const { effort, format } = outputConfig;
  if (effort !== undefined && !EFFORTS.includes(effort)) {
    return invalidRequest(`Field "output_config.effort" must be one of: ${EFFORTS.join(', ')}`);
  }
  if (format === undefined || format === null) return null;
  if (!isPlainObject(format) || format.type !== 'json_schema' || !isPlainObject(format.schema)) {
    return invalidRequest('Field "output_config.format" must be an object with type "json_schema" and a "schema" object');
  }
  const size = Buffer.byteLength(JSON.stringify(format.schema));
  if (size > MAX_SCHEMA_BYTES) {
    return invalidRequest(`Field "output_config.format.schema" exceeds ${MAX_SCHEMA_BYTES} bytes (got ${size})`);
  }
  return null;
}

// The providers already speak OpenAI's response_format, which /v1/chat/completions hands them.
function responseFormatFor(outputConfig) {
  const format = outputConfig?.format;
  return format ? { type: 'json_schema', json_schema: { name: 'output', schema: format.schema } } : undefined;
}

function isEmptyContent(content) {
  if (typeof content === 'string') return content === '';
  return content.length === 0 || content.every((block) => block?.type === 'text' && block.text === '');
}

/**
 * Validate Anthropic Messages request body.
 * Returns null if valid, or an error object if invalid.
 */
const MESSAGE_ROLES = ['user', 'assistant', 'system'];

function validate(body) {
  if (!isPlainObject(body)) {
    return invalidRequest('Request body must be a JSON object');
  }

  const { model, messages, max_tokens } = body;

  if (!model) {
    return invalidRequest('Missing required field: model');
  }

  if (max_tokens === undefined || max_tokens === null) {
    return invalidRequest('Missing required field: max_tokens');
  }

  if (typeof max_tokens !== 'number' || !Number.isInteger(max_tokens) || max_tokens < 1 || max_tokens > 128000) {
    return invalidRequest('Field "max_tokens" must be an integer between 1 and 128000');
  }

  if (!messages || !Array.isArray(messages) || messages.length === 0) {
    return invalidRequest('Missing required field: messages (must be a non-empty array)');
  }

  for (let i = 0; i < messages.length; i++) {
    const msg = messages[i];
    if (!msg || typeof msg.role !== 'string') {
      return invalidRequest(`messages[${i}] must have a string "role" field`);
    }
    // The API takes a system message mid-conversation (conformance case B10), and nothing else.
    if (!MESSAGE_ROLES.includes(msg.role)) {
      return invalidRequest(`messages[${i}].role must be one of: ${MESSAGE_ROLES.join(', ')}`);
    }
    if (typeof msg.content !== 'string' && !Array.isArray(msg.content)) {
      return invalidRequest(`messages[${i}].content must be a string or array`);
    }
  }

  const hasUser = messages.some((m) => m.role === 'user');
  if (!hasUser) {
    return invalidRequest('messages must contain at least one message with role "user"');
  }

  const empty = messages.findIndex((m) => m.role === 'user' && isEmptyContent(m.content));
  if (empty !== -1) {
    return invalidRequest(`messages.${empty}: user messages must have non-empty content`);
  }

  // Every current Claude model refuses a prefill, and flattened into one prompt it would read as
  // an earlier turn rather than the start of the answer.
  if (messages[messages.length - 1].role === 'assistant') {
    return invalidRequest('This model does not support assistant message prefill. The conversation must end with a user message.');
  }

  if (!resolveProvider(model)) {
    return invalidRequest(`Unknown model: ${model}. Use GET /v1/models for available models.`);
  }

  if (body.temperature !== undefined) {
    if (typeof body.temperature !== 'number' || body.temperature < 0 || body.temperature > 1) {
      return invalidRequest('Field "temperature" must be a number between 0 and 1');
    }
  }

  if (body.top_p !== undefined) {
    if (typeof body.top_p !== 'number' || body.top_p < 0 || body.top_p > 1) {
      return invalidRequest('Field "top_p" must be a number between 0 and 1');
    }
  }

  if (body.output_config !== undefined) {
    const outputConfigError = validateOutputConfig(body.output_config);
    if (outputConfigError) return outputConfigError;
  }

  if (body.stop_sequences !== undefined) {
    if (!Array.isArray(body.stop_sequences)) {
      return invalidRequest('Field "stop_sequences" must be an array of strings');
    }
    for (const s of body.stop_sequences) {
      if (typeof s !== 'string') {
        return invalidRequest('Field "stop_sequences" elements must be strings');
      }
    }
  }

  return refuseAnthropicTools(body);
}

/**
 * POST /v1/messages handler (Anthropic Messages API format)
 */
/**
 * Common pre-flight for /v1/messages: validate, enforce model restrictions,
 * extract and sanitize content.
 * Returns params object or sends error and returns null.
 */
function preflight(req, res) {
  const err = validate(req.body);
  if (err) { sendAnthropicError(res, err); return null; }

  const { model, max_tokens, temperature, top_p } = req.body;

  if (req.allowedModels && req.allowedModels.length > 0) {
    const providerObj = resolveProvider(model);
    const providerName = providerObj ? providerObj.name : null;
    if (!req.allowedModels.includes(model) && (!providerName || !req.allowedModels.includes(providerName))) {
      sendAnthropicError(res, invalidRequest(
        `Model "${model}" is not allowed for this API key. Allowed: ${req.allowedModels.join(', ')}`
      ));
      return null;
    }
  }

  // Normalize system prompt (string or array of text blocks)
  let systemParam = req.body.system || null;
  if (Array.isArray(systemParam)) {
    const parts = [];
    for (let i = 0; i < systemParam.length; i++) {
      const block = systemParam[i];
      if (!block || block.type !== 'text' || typeof block.text !== 'string') {
        sendAnthropicError(res, invalidRequest(
          `system[${i}] must be a text block with "type": "text" and string "text" field`
        ));
        return null;
      }
      parts.push(block.text);
    }
    systemParam = parts.join('\n');
  } else if (systemParam !== null && typeof systemParam !== 'string') {
    sendAnthropicError(res, invalidRequest('Field "system" must be a string or array of text blocks'));
    return null;
  }

  const extracted = extractPrompt(req.body.messages, systemParam);
  if (extracted.error) {
    sendAnthropicError(res, invalidRequest(extracted.error));
    return null;
  }

  let { prompt, system } = extracted;
  prompt = sanitize(prompt);
  if (system) system = sanitize(system);

  const response_format = responseFormatFor(req.body.output_config);
  const effort = req.body.output_config?.effort;
  return { model, max_tokens, temperature, top_p, response_format, effort, longContext: wantsLongContext(req), prompt, system };
}

async function messagesHandler(req, res) {
  const params = preflight(req, res);
  if (!params) return;

  if (req.body.stream === true) {
    return handleAnthropicStream(req, res, params);
  }

  const { model, max_tokens, temperature, top_p, response_format, effort, longContext, prompt, system } = params;
  const startTime = Date.now();
  res.locals.provider = null;
  res.locals.model = model;

  try {
    const allowFallback = req.headers['x-shellm-allow-fallback'] !== 'false';
    const result = await route({ model, prompt, system, max_tokens, temperature, top_p, response_format, effort, longContext, request_id: req.requestId, allowFallback, allowedModels: req.allowedModels, job: jobFor(req) });
    res.locals.provider = result.provider;
    res.locals.queued_ms = result.queued_ms ?? null;
    res.locals.cli_ms = result.cli_ms ?? null;
    res.locals.cost_usd = result.cost_usd ?? null;
    res.locals.usage = result.usage ?? null;
    res.locals.metrics = result.metrics ?? null;
    res.locals.cost_estimate_usd = estimateFor(res.locals);

    res.set('X-Powered-By', 'SheLLM');
    res.set('X-Queue-Depth', String(queue.stats.pending));
    res.set('X-Queue-Active', String(queue.stats.active));
    res.set('x-shellm-queue-ms', String(result.queued_ms ?? 0));
    res.set('x-shellm-queue-position', String(result.queue_position ?? 0));
    if (result.original_provider) {
      res.set('X-SheLLM-Fallback-Provider', result.provider);
    }

    res.json({
      id: `msg_${req.requestId}`,
      type: 'message',
      role: 'assistant',
      content: [{ type: 'text', text: result.content }],
      model: result.upstream_model || result.model,
      stop_reason: 'end_turn',
      stop_sequence: null,
      stop_details: null,
      container: null,
      diagnostics: null,
      usage: anthropicUsage(result.usage),
      x_shellm: shellmMeta({
        cost_usd: result.cost_usd ?? null,
        cost_estimate_usd: res.locals.cost_estimate_usd,
        queue_ms: result.queued_ms ?? null,
        cli_ms: result.duration_ms != null ? result.duration_ms - (result.queued_ms ?? 0) : null,
      }),
    });
  } catch (catchErr) {
    res.locals.provider = catchErr.provider ?? null;
    res.locals.cli_ms = catchErr.cli_ms ?? null;
    const errObj = fromCatchable(catchErr, model);
    errObj.duration_ms = Date.now() - startTime;
    sendAnthropicError(res, errObj);
  }
}

/**
 * Handle streaming response for /v1/messages (Anthropic SSE format).
 */
async function handleAnthropicStream(req, res, { model, max_tokens, temperature, top_p, response_format, effort, longContext, prompt, system }) {
  const logger = require('../../lib/logger');

  let provider;
  try {
    provider = selectProvider(model);
  } catch (err) {
    logger.debug({ event: 'stream_blocked', reason: err.message, model });
    return sendAnthropicError(res, err);
  }
  const probe = holdsProbe(provider.name);

  res.locals.provider = provider.name;
  res.locals.model = model;
  res.locals.streamed = 1;

  logger.debug({ event: 'stream_start', format: 'anthropic', provider: provider.name, model, request_id: req.requestId });

  const streamStart = Date.now();
  let ttftMs = null;
  const ac = new AbortController();
  res.set('X-Powered-By', 'SheLLM');
  // Read before the headers go out: once they are flushed nothing else can be added, and the
  // queue cannot move between this line and enqueue below.
  res.set('x-shellm-queue-position', String(queue.nextPosition));
  initSSE(res);
  const stopKeepAlive = keepAlive(res);

  // Client disconnect detection
  const disconnectCheck = setInterval(() => {
    if (req.socket?.destroyed) {
      logger.debug({ event: 'stream_client_disconnect', request_id: req.requestId });
      ac.abort();
      clearInterval(disconnectCheck);
    }
  }, 1000);
  res.on('finish', () => clearInterval(disconnectCheck));

  const id = `msg_${req.requestId}`;
  const responseModel = model;
  let slotAcquired = false;
  let stopQueueNotices = null;
  let queuedMs = null;
  let cliStart = null;

  try {
    await queue.enqueue(async ({ queued_ms }) => {
      if (stopQueueNotices) stopQueueNotices();
      queuedMs = queued_ms;
      res.locals.queued_ms = queued_ms;
      // Stream concurrency check (inside queue to avoid holding slots while waiting)
      if (!acquireStreamSlot()) {
        sendStreamError(res, rateLimited('Too many concurrent streams, try again later'));
        return;
      }
      slotAcquired = true;
      cliStart = Date.now();
      // Estimate input tokens from prompt length (real count unavailable during streaming)
      const estimatedInputTokens = Math.ceil(prompt.length / 4);
      sendMessageStart(res, id, responseModel, estimatedInputTokens);
      sendContentBlockStart(res, 0);
      sendPing(res);

      const streamFn = provider.chatStream;
      let chunkCount = 0;
      let totalChars = 0;
      let reportedUsage = null;

      if (streamFn) {
        logger.debug({ event: 'stream_calling_provider', format: 'anthropic', provider: provider.name, hasChatStream: true });
        for await (const event of streamFn({ prompt, system, max_tokens, temperature, top_p, response_format, effort, longContext, model, signal: ac.signal })) {
          if (ac.signal.aborted) { logger.debug({ event: 'stream_aborted', chunkCount }); break; }
          if (event.type === 'usage') {
            reportedUsage = event.usage;
            res.locals.usage = event.usage ?? null;
            res.locals.cost_usd = event.cost_usd ?? null;
            res.locals.metrics = event.metrics ?? null;
            res.locals.cost_estimate_usd = estimateFor(res.locals);
          }
          if (event.type === 'delta') {
            chunkCount++;
            totalChars += event.content.length;
            if (chunkCount === 1) {
              ttftMs = Date.now() - streamStart;
              logger.debug({ event: 'stream_first_token', ttft_ms: ttftMs, request_id: req.requestId });
            }
            sendContentBlockDelta(res, 0, event.content);
          }
        }
      } else {
        logger.debug({ event: 'stream_fallback', format: 'anthropic', provider: provider.name });
        const result = await provider.chat({ prompt, system, max_tokens, temperature, top_p, response_format, effort, longContext, model });
        totalChars += result.content.length;
        sendContentBlockDelta(res, 0, result.content);
      }

      if (!ac.signal.aborted) {
        recordSuccess(provider.name);
        res.locals.cli_ms = Date.now() - cliStart;
        const outputTokens = reportedUsage?.output_tokens ?? Math.ceil(totalChars / 4);
        sendContentBlockStop(res, 0);
        sendMessageDelta(res, 'end_turn', outputTokens, {
          ttft_ms: ttftMs,
          input_tokens: reportedUsage?.input_tokens ?? null,
          cache: anthropicCacheUsage(reportedUsage),
          meta: shellmMeta({
            cost_usd: res.locals.cost_usd ?? null,
            cost_estimate_usd: res.locals.cost_estimate_usd ?? null,
            queue_ms: queuedMs,
            cli_ms: res.locals.cli_ms,
            ttft_ms: ttftMs,
          }),
        });
        sendMessageStop(res);
        logger.debug({ event: 'stream_complete', format: 'anthropic', ttft_ms: ttftMs, request_id: req.requestId });
      }
    }, { ...jobFor(req, { stream: true }), provider: provider.name, model }, { onQueued: (position) => { stopQueueNotices = announceQueued(res, position); } });
  } catch (err) {
    logger.debug({ event: 'stream_error', format: 'anthropic', error: err.message, request_id: req.requestId });
    const failure = fromCatchable(err, provider.name);
    if (!ac.signal.aborted && !isClientError(failure)) recordFailure(provider.name, failure);
    keepProviderLimit(res, failure, cliStart);
    if (cliStart != null) res.locals.cli_ms = Date.now() - cliStart;
    if (!ac.signal.aborted && !res.writableEnded) {
      recordErrorCode(res, failure);
      sendStreamError(res, failure);
    }
  } finally {
    stopKeepAlive();
    if (stopQueueNotices) stopQueueNotices();
    if (slotAcquired) releaseStreamSlot();
    if (probe) releaseProbe(provider.name);
  }
}

module.exports = { messagesHandler, extractContent, extractPrompt, validate };
