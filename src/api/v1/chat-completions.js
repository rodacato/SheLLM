const { resolveProvider } = require('../../routing');
const { openAIUsage } = require('./usage');
const { wantsLongContext } = require('./betas');
const { sanitize } = require('../../middleware/sanitize');
const { invalidRequest, sendOpenAIError } = require('../../errors');
const { sendSSEChunk, sendSSEDone, sendSSEError } = require('../../lib/sse');
const { imagePart, renderParts, maxImages } = require('./image-parts');
const { refuseOpenAITools } = require('./function-calling');
const {
  isPlainObject,
  MAX_SCHEMA_BYTES,
  checkAllowedModel,
  dispatchBuffered,
  dispatchStream,
} = require('./dispatch');

const text = (value) => ({ type: 'text', text: value });

/**
 * Normalize message content to a plain string.
 * Accepts a string (returned as-is) or an array of OpenAI content parts: `text`, and
 * `image_url` in a user message. An image stands in the string as an "[image N]" marker, N
 * counted across the whole request, and `parts` keeps where each one sat among the text.
 * Returns { error } if the content is invalid.
 */
function normalizeContent(content, { index, role, imagesSoFar }) {
  if (typeof content === 'string') return { content };

  const shapeError = { error: invalidRequest(`messages[${index}].content must be a string or an array of text and image_url parts`) };
  if (!Array.isArray(content)) return shapeError;

  const parts = [];
  let images = imagesSoFar;
  for (let i = 0; i < content.length; i++) {
    const block = content[i];
    if (!block || typeof block !== 'object') return shapeError;
    if (i > 0) parts.push(text('\n'));

    if (block.type === 'text' && typeof block.text === 'string') {
      parts.push(text(block.text));
    } else if (block.type === 'image_url') {
      const where = `messages[${index}].content[${i}]`;
      if (role !== 'user') return { error: invalidRequest(`${where}: an image is only accepted in a user message`) };
      if (++images > maxImages()) return { error: invalidRequest(`Too many images: the limit is ${maxImages()} per request`) };
      const image = imagePart(block.image_url, where, images);
      if (image.error) return image;
      parts.push(image.part);
    } else {
      return shapeError;
    }
  }

  const withImages = images > imagesSoFar;
  return { content: renderParts(parts), parts: withImages ? parts : undefined, images };
}

function normalizeMessages(messages) {
  const normalized = [];
  let imagesSoFar = 0;
  for (let i = 0; i < messages.length; i++) {
    const msg = messages[i];
    if (!msg || typeof msg.role !== 'string') {
      return { error: invalidRequest(`messages[${i}] must have a string "role" field`) };
    }
    const result = normalizeContent(msg.content, { index: i, role: msg.role, imagesSoFar });
    if (result.error) return { error: result.error };
    const entry = { role: msg.role, content: result.content };
    if (result.parts) {
      entry.parts = result.parts;
      imagesSoFar = result.images;
    }
    normalized.push(entry);
  }
  return { messages: normalized };
}

function mergeText(parts) {
  const merged = [];
  for (const part of parts) {
    const last = merged.at(-1);
    if (part.type === 'text' && last?.type === 'text') last.text += part.text;
    else merged.push(part.type === 'text' ? text(part.text) : part);
  }
  return merged;
}

// The same flattening as the prompt string, keeping each image in its place.
function conversationParts(conversation, single) {
  if (!conversation.some((m) => m.parts)) return null;
  if (single) return mergeText(conversation[0].parts);
  return mergeText(conversation.flatMap((m, i) => [
    ...(i > 0 ? [text('\n')] : []),
    text(`${m.role}: `),
    ...(m.parts || [text(m.content)]),
  ]));
}

/**
 * Extract system prompt and user prompt from OpenAI messages array.
 * - First message with role "system" or "developer" (OpenAI's newer name for it) becomes the system prompt
 * - Single user message: content used directly as prompt
 * - Multi-turn: non-system messages formatted as "role: content\n" pairs
 */
function extractMessages(messages) {
  let system = null;
  const conversation = [];

  for (const msg of messages) {
    if ((msg.role === 'system' || msg.role === 'developer') && system === null) {
      system = msg.content;
    } else {
      conversation.push(msg);
    }
  }

  const single = conversation.length === 1 && conversation[0].role === 'user';
  const prompt = single
    ? conversation[0].content
    : conversation.map((m) => `${m.role}: ${m.content}`).join('\n');

  return { prompt, system, parts: conversationParts(conversation, single) };
}

const SCHEMA_NAME = /^[a-zA-Z0-9_-]{1,64}$/;

function validateResponseFormat(format) {
  if (!isPlainObject(format) || !['json_object', 'json_schema', 'text'].includes(format.type)) {
    return invalidRequest('Field "response_format" must be an object with type "json_schema", "json_object" or "text"');
  }
  if (format.type !== 'json_schema') return null;

  const spec = format.json_schema;
  if (!isPlainObject(spec)) {
    return invalidRequest('Field "response_format.json_schema" must be an object with "name" and "schema"');
  }
  if (typeof spec.name !== 'string' || !SCHEMA_NAME.test(spec.name)) {
    return invalidRequest('Field "response_format.json_schema.name" must be 1-64 letters, digits, underscores or dashes');
  }
  if (!isPlainObject(spec.schema)) {
    return invalidRequest('Field "response_format.json_schema.schema" must be a JSON Schema object');
  }
  if (spec.strict !== undefined && spec.strict !== null && typeof spec.strict !== 'boolean') {
    return invalidRequest('Field "response_format.json_schema.strict" must be a boolean');
  }
  const size = Buffer.byteLength(JSON.stringify(spec.schema));
  if (size > MAX_SCHEMA_BYTES) {
    return invalidRequest(`Field "response_format.json_schema.schema" exceeds ${MAX_SCHEMA_BYTES} bytes (got ${size})`);
  }
  return null;
}

// OpenAI's values.
const REASONING_EFFORTS = ['minimal', 'low', 'medium', 'high'];

/**
 * Validate OpenAI chat completions request body without mutating body.messages.
 * Returns { error } if invalid, or { messages } with normalized message copies if valid.
 */
function validateAndNormalize(body) {
  if (!isPlainObject(body)) {
    return { error: invalidRequest('Request body must be a JSON object') };
  }

  const { model, messages, max_tokens } = body;

  if (!model) {
    return { error: invalidRequest('Missing required field: model') };
  }

  if (!messages || !Array.isArray(messages) || messages.length === 0) {
    return { error: invalidRequest('Missing required field: messages (must be a non-empty array)') };
  }

  const normalized = normalizeMessages(messages);
  if (normalized.error) return { error: normalized.error };

  const hasUser = normalized.messages.some((m) => m.role === 'user');
  if (!hasUser) {
    return { error: invalidRequest('messages must contain at least one message with role "user"') };
  }

  if (!resolveProvider(model)) {
    return { error: invalidRequest(`Unknown model: ${model}. Use GET /v1/models for available models.`) };
  }

  if (max_tokens != null) {
    if (typeof max_tokens !== 'number' || !Number.isInteger(max_tokens) || max_tokens < 1 || max_tokens > 128000) {
      return { error: invalidRequest('Field "max_tokens" must be an integer between 1 and 128000') };
    }
  }

  if (body.temperature != null) {
    if (typeof body.temperature !== 'number' || body.temperature < 0 || body.temperature > 2) {
      return { error: invalidRequest('Field "temperature" must be a number between 0 and 2') };
    }
  }

  if (body.top_p != null) {
    if (typeof body.top_p !== 'number' || body.top_p < 0 || body.top_p > 1) {
      return { error: invalidRequest('Field "top_p" must be a number between 0 and 1') };
    }
  }

  if (body.response_format != null) {
    const formatError = validateResponseFormat(body.response_format);
    if (formatError) return { error: formatError };
  }

  if (body.reasoning_effort != null && !REASONING_EFFORTS.includes(body.reasoning_effort)) {
    return { error: invalidRequest(`Field "reasoning_effort" must be one of: ${REASONING_EFFORTS.join(', ')}`) };
  }

  if (body.stream_options !== undefined && body.stream_options !== null) {
    if (body.stream !== true) {
      return { error: invalidRequest('Field "stream_options" can only be used when "stream" is true') };
    }
    if (typeof body.stream_options !== 'object' || Array.isArray(body.stream_options)) {
      return { error: invalidRequest('Field "stream_options" must be an object') };
    }
    if (body.stream_options.include_usage !== undefined && typeof body.stream_options.include_usage !== 'boolean') {
      return { error: invalidRequest('Field "stream_options.include_usage" must be a boolean') };
    }
  }

  if (body.stop !== undefined && body.stop !== null) {
    if (typeof body.stop !== 'string' && !Array.isArray(body.stop)) {
      return { error: invalidRequest('Field "stop" must be a string or array of strings') };
    }
    if (Array.isArray(body.stop)) {
      if (body.stop.length > 4) {
        return { error: invalidRequest('Field "stop" array must have at most 4 elements') };
      }
      for (const s of body.stop) {
        if (typeof s !== 'string') {
          return { error: invalidRequest('Field "stop" array elements must be strings') };
        }
      }
    }
  }

  const toolsError = refuseOpenAITools(body);
  if (toolsError) return { error: toolsError };

  return { messages: normalized.messages };
}

/**
 * Validate OpenAI chat completions request body.
 * Returns null if valid, or an error object if invalid.
 */
function validate(body) {
  return validateAndNormalize(body).error || null;
}

/**
 * Common pre-flight: validate, enforce model restrictions, sanitize.
 * Returns { model, max_tokens, prompt, system } or sends error and returns null.
 */
function preflight(req, res) {
  const checked = validateAndNormalize(req.body);
  if (checked.error) { sendOpenAIError(res, checked.error); return null; }

  const { model, max_tokens, temperature, top_p, response_format } = req.body;
  const allowErr = checkAllowedModel(req, model);
  if (allowErr) { sendOpenAIError(res, allowErr); return null; }

  let { prompt, system, parts } = extractMessages(checked.messages);
  prompt = sanitize(prompt);
  if (system) system = sanitize(system);
  if (parts) parts = parts.map((part) => (part.type === 'text' ? { ...part, text: sanitize(part.text) } : part));

  // Neither CLI takes minimal: low is claude's floor, and codex's default model refuses it.
  const effort = req.body.reasoning_effort === 'minimal' ? 'low' : req.body.reasoning_effort;
  return { model, max_tokens, temperature, top_p, response_format, effort, longContext: wantsLongContext(req), prompt, parts, system };
}

/**
 * POST /v1/chat/completions handler
 */
async function chatCompletionsHandler(req, res) {
  const params = preflight(req, res);
  if (!params) return;

  if (req.body.stream === true) {
    return handleStream(req, res, params);
  }

  return dispatchBuffered(req, res, params, {
    sendError: sendOpenAIError,
    formatResponse: (result, meta) => ({
      id: `chatcmpl-${req.requestId}`,
      object: 'chat.completion',
      created: Math.floor(Date.now() / 1000),
      model: result.upstream_model || result.model,
      choices: [{
        index: 0,
        message: { role: 'assistant', content: result.content, refusal: null },
        logprobs: null,
        finish_reason: 'stop',
      }],
      usage: openAIUsage(result.usage),
      x_shellm: meta,
    }),
  });
}

/**
 * Handle streaming response (stream: true).
 * Holds a queue slot for the full stream duration.
 */
async function handleStream(req, res, params) {
  const id = `chatcmpl-${req.requestId}`;
  const created = Math.floor(Date.now() / 1000);
  const includeUsage = req.body.stream_options?.include_usage === true;
  let responseModel = params.model;
  let sentRole = false;

  return dispatchStream(req, res, params, {
    sendPreStreamError: sendOpenAIError,
    sendStreamError: sendSSEError,
    onDelta(content, info) {
      responseModel = info.model;
      if (!sentRole) {
        // Send role and content as separate chunks per OpenAI spec
        sendSSEChunk(res, { id, object: 'chat.completion.chunk', created, model: responseModel, choices: [{ index: 0, delta: { role: 'assistant' }, finish_reason: null }] });
        sentRole = true;
      }
      sendSSEChunk(res, { id, object: 'chat.completion.chunk', created, model: responseModel, choices: [{ index: 0, delta: { content }, finish_reason: null }] });
    },
    onComplete({ result, meta, ttftMs }) {
      const model = result.model || responseModel;
      const finalChunk = { id, object: 'chat.completion.chunk', created, model, choices: [{ index: 0, delta: {}, finish_reason: 'stop' }] };
      if (ttftMs != null) finalChunk.shellm = { ttft_ms: ttftMs };
      finalChunk.x_shellm = meta;
      sendSSEChunk(res, finalChunk);

      // The usage chunk carries no choices and comes last, as the OpenAI API sends it.
      if (includeUsage) {
        sendSSEChunk(res, {
          id,
          object: 'chat.completion.chunk',
          created,
          model,
          choices: [],
          usage: openAIUsage(res.locals.usage),
          x_shellm: meta,
        });
      }

      sendSSEDone(res);
    },
  });
}

module.exports = { chatCompletionsHandler, extractMessages, validate, MAX_SCHEMA_BYTES };
