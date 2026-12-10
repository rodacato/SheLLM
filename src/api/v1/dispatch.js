'use strict';

const { route, routeStream, resolveProvider, queue } = require('../../routing');
const { jobFor } = require('../../infra/queue');
const { invalidRequest, fromCatchable, keepProviderLimit, recordErrorCode } = require('../../errors');
const { initSSE, announceQueued, keepAlive } = require('../../lib/sse');
const { shellmMeta } = require('../../lib/shellm-meta');
const { estimateFor } = require('../../infra/model-prices');
const logger = require('../../lib/logger');

// Claude takes the schema as one argv string, and Linux caps a single argument at 128 KiB.
const MAX_SCHEMA_BYTES = 100 * 1024;

function isPlainObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function checkAllowedModel(req, model) {
  if (!req.allowedModels || req.allowedModels.length === 0) return null;
  const providerObj = resolveProvider(model);
  const providerName = providerObj ? providerObj.name : null;
  if (!req.allowedModels.includes(model) && (!providerName || !req.allowedModels.includes(providerName))) {
    return invalidRequest(
      `Model "${model}" is not allowed for this API key. Allowed: ${req.allowedModels.join(', ')}`
    );
  }
  return null;
}

async function dispatchBuffered(req, res, params, { sendError, formatResponse }) {
  const { model, max_tokens, temperature, top_p, response_format, effort, longContext, prompt, parts, system } = params;
  const startTime = Date.now();
  res.locals.provider = null;
  res.locals.model = model;

  const ac = new AbortController();
  const onClose = () => {
    if (!res.writableFinished) ac.abort();
  };
  if (typeof res.on === 'function') res.on('close', onClose);

  try {
    const allowFallback = req.headers['x-shellm-allow-fallback'] !== 'false';
    const result = await route({
      model, prompt, parts, system, max_tokens, temperature, top_p, response_format, effort, longContext,
      request_id: req.requestId, allowFallback, allowedModels: req.allowedModels, job: jobFor(req), signal: ac.signal,
    });

    res.locals.provider = result.provider;
    res.locals.queued_ms = result.queued_ms ?? null;
    res.locals.cli_ms = result.cli_ms ?? null;
    res.locals.cost_usd = result.cost_usd ?? null;
    res.locals.usage = result.usage ?? null;
    res.locals.metrics = result.metrics ?? null;
    res.locals.cost_estimate_usd = estimateFor(res.locals);

    if (ac.signal.aborted || res.writableEnded) return;

    res.set('X-Powered-By', 'SheLLM');
    res.set('X-Queue-Depth', String(queue.stats.pending));
    res.set('X-Queue-Active', String(queue.stats.active));
    res.set('x-shellm-queue-ms', String(result.queued_ms ?? 0));
    res.set('x-shellm-queue-position', String(result.queue_position ?? 0));
    if (result.original_provider) {
      res.set('X-SheLLM-Fallback-Provider', result.provider);
    }

    const meta = shellmMeta({
      cost_usd: result.cost_usd ?? null,
      cost_estimate_usd: res.locals.cost_estimate_usd,
      queue_ms: result.queued_ms ?? null,
      cli_ms: result.duration_ms != null ? result.duration_ms - (result.queued_ms ?? 0) : null,
    });

    res.json(formatResponse(result, meta));
  } catch (catchErr) {
    res.locals.provider = catchErr.provider ?? null;
    res.locals.cli_ms = catchErr.cli_ms ?? null;
    if (ac.signal.aborted || catchErr?.name === 'AbortError' || res.writableEnded) return;
    const errObj = fromCatchable(catchErr, model);
    errObj.duration_ms = Date.now() - startTime;
    sendError(res, errObj);
  } finally {
    if (typeof res.removeListener === 'function') res.removeListener('close', onClose);
  }
}

async function dispatchStream(req, res, params, {
  format,
  sendPreStreamError,
  sendStreamError,
  onStreamStart,
  onDelta,
  onComplete,
}) {
  const { model, max_tokens, temperature, top_p, response_format, effort, longContext, prompt, parts, system } = params;
  const allowFallback = req.headers['x-shellm-allow-fallback'] !== 'false';
  const ac = new AbortController();

  let sseStarted = false;
  let activeProvider = null;
  let stopKeepAlive = null;
  let stopQueueNotices = null;
  let disconnectCheck = null;
  let onClose = null;
  let queuedMs = null;
  let ttftMs = null;
  let reportedUsage = null;

  res.locals.model = model;

  try {
    const result = await routeStream({
      model, prompt, parts, system, max_tokens, temperature, top_p, response_format, effort, longContext,
      request_id: req.requestId,
      allowFallback,
      allowedModels: req.allowedModels,
      job: jobFor(req, { stream: true }),
      signal: ac.signal,
      onSelected({ provider, original_provider }) {
        activeProvider = provider;
        res.locals.provider = provider;
        res.locals.streamed = 1;
        logger.debug({ event: 'stream_start', ...(format && { format }), provider, model, request_id: req.requestId });

        res.set('X-Powered-By', 'SheLLM');
        // Read before the headers go out: once they are flushed nothing else can be added, and the
        // queue cannot move between this line and enqueue below.
        res.set('x-shellm-queue-position', String(queue.nextPosition));
        if (original_provider) {
          res.set('X-SheLLM-Fallback-Provider', provider);
        }
        initSSE(res);
        sseStarted = true;
        stopKeepAlive = keepAlive(res);

        // Detect client disconnect: poll socket state instead of relying only on close events
        // (Express close events fire prematurely after flushHeaders in some environments).
        onClose = () => {
          if (!res.writableFinished && req.socket?.destroyed) {
            logger.debug({ event: 'stream_client_disconnect', request_id: req.requestId });
            ac.abort();
          }
        };
        if (typeof res.on === 'function') res.on('close', onClose);
        disconnectCheck = setInterval(() => {
          if (req.socket?.destroyed) {
            logger.debug({ event: 'stream_client_disconnect', request_id: req.requestId });
            ac.abort();
            clearInterval(disconnectCheck);
            disconnectCheck = null;
          }
        }, 1000);
        disconnectCheck.unref?.();
        if (typeof res.on === 'function') {
          res.on('finish', () => {
            if (disconnectCheck) {
              clearInterval(disconnectCheck);
              disconnectCheck = null;
            }
          });
        }
        logger.debug({ event: 'stream_queue_wait', active: queue.stats.active, pending: queue.stats.pending, request_id: req.requestId });
      },
      onQueued(position) {
        stopQueueNotices = announceQueued(res, position);
      },
      onQueueEntered({ queued_ms }) {
        if (stopQueueNotices) {
          stopQueueNotices();
          stopQueueNotices = null;
        }
        queuedMs = queued_ms;
        res.locals.queued_ms = queued_ms;
        logger.debug({ event: 'stream_queue_entered', request_id: req.requestId });
      },
      onProvider({ provider }) {
        activeProvider = provider;
        res.locals.provider = provider;
        reportedUsage = null;
        res.locals.usage = null;
        res.locals.cost_usd = null;
        res.locals.metrics = null;
        res.locals.cost_estimate_usd = null;
      },
      onStreamStart(info) {
        if (ac.signal.aborted || res.writableEnded) return;
        if (onStreamStart) onStreamStart(info);
      },
      onDelta(content, info) {
        if (ac.signal.aborted || res.writableEnded) return;
        if (info.isFirst) ttftMs = info.ttft_ms;
        if (onDelta) onDelta(content, info);
      },
      onUsage({ usage, cost_usd, metrics }) {
        reportedUsage = usage ?? null;
        res.locals.usage = usage ?? null;
        res.locals.cost_usd = cost_usd ?? null;
        res.locals.metrics = metrics ?? null;
        res.locals.cost_estimate_usd = estimateFor(res.locals);
      },
    });

    if (!ac.signal.aborted && !result?.aborted && !res.writableEnded) {
      res.locals.provider = result.provider;
      res.locals.cli_ms = result.cli_ms;
      const meta = shellmMeta({
        cost_usd: res.locals.cost_usd ?? null,
        cost_estimate_usd: res.locals.cost_estimate_usd ?? null,
        queue_ms: queuedMs,
        cli_ms: res.locals.cli_ms,
        ttft_ms: ttftMs,
      });
      onComplete({ result, meta, ttftMs, reportedUsage });
      logger.debug({ event: 'stream_complete', ...(format && { format }), ttft_ms: ttftMs, request_id: req.requestId });
    }
  } catch (err) {
    if (!sseStarted) {
      logger.debug({ event: 'stream_blocked', reason: err.message, model });
      sendPreStreamError(res, err);
      return;
    }

    logger.debug({ event: 'stream_error', ...(format && { format }), error: err.message, request_id: req.requestId });
    const providerName = err.provider ?? activeProvider;
    const failure = fromCatchable(err, providerName);
    if (err.provider) res.locals.provider = err.provider;
    if (err.cli_ms != null) res.locals.cli_ms = err.cli_ms;
    keepProviderLimit(res, failure, err.cli_ms ?? null);

    if (!ac.signal.aborted && err?.name !== 'AbortError' && !res.writableEnded) {
      // The headers went out as 200, so the log learns what failed from error_code alone.
      recordErrorCode(res, failure);
      sendStreamError(res, failure);
    }
  } finally {
    if (stopKeepAlive) stopKeepAlive();
    if (stopQueueNotices) stopQueueNotices();
    if (disconnectCheck) {
      clearInterval(disconnectCheck);
      disconnectCheck = null;
    }
    if (onClose && typeof res.removeListener === 'function') {
      res.removeListener('close', onClose);
    }
  }
}

module.exports = {
  isPlainObject,
  MAX_SCHEMA_BYTES,
  checkAllowedModel,
  dispatchBuffered,
  dispatchStream,
};
