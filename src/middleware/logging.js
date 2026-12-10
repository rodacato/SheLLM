'use strict';

const logger = require('../lib/logger');
const { getDb, insertRequestLog } = require('../db');
const metrics = require('../infra/metrics');

// Scraped and probed every few seconds. A failure still logs: a wrong scrape token is worth a line.
const QUIET_PATHS = ['/health', '/metrics'];
const UNMEASURED_PATHS = ['/metrics'];

function isUnder(path, prefixes) {
  return prefixes.some((p) => path === p || path.startsWith(`${p}/`) || path.startsWith(`${p}?`));
}

// Cache reads and writes are billed and dominate the count; summing only in/out under-reports
// a cached request by orders of magnitude and stops `tokens` from matching `cost_usd`.
function billableTokens(usage) {
  if (!usage) return null;
  return (usage.input_tokens || 0) + (usage.output_tokens || 0)
    + (usage.cache_creation_input_tokens || 0) + (usage.cache_read_input_tokens || 0);
}

function requestLogger(req, res, next) {
  const start = Date.now();
  let logged = false;

  function record({ aborted = false } = {}) {
    if (logged) return;
    logged = true;

    const status = aborted ? 499 : res.statusCode;
    const errorCode = aborted
      ? (res.locals.error_code || 'client_aborted')
      : (res.locals.error_code || null);
    if (aborted && !res.locals.error_code) {
      res.locals.error_code = errorCode;
    }

    const duration_ms = Date.now() - start;
    const entry = {
      event: 'request',
      method: req.method,
      url: req.originalUrl || req.url,
      status,
      duration_ms,
      request_id: req.requestId || null,
      client: req.clientName || null,
      provider: res.locals.provider || null,
      model: res.locals.model || null,
      origin: req.headers?.origin || null,
    };

    if (status >= 500) {
      logger.error(entry);
    } else if (status >= 400) {
      logger.warn(entry);
    } else if (!isUnder(req.url, QUIET_PATHS)) {
      logger.info(entry);
    }

    if (!isUnder(req.url, UNMEASURED_PATHS)) {
      metrics.recordHttp(req, aborted ? { statusCode: 499 } : res, duration_ms);
    }
    metrics.recordLlm(res);

    // Persist /v1/* requests to SQLite and emit for live feed. A CORS preflight is not a call
    // to a provider, and counting it would skew every per-key request and cost figure.
    if (req.url.startsWith('/v1/') && req.method !== 'OPTIONS' && getDb()) {
      const usage = res.locals.usage;
      const reqMetrics = res.locals.metrics || {};
      insertRequestLog({
        request_id: req.requestId || null,
        client_name: req.clientName || null,
        client_id: req.clientId || null,
        method: req.method,
        path: req.path || req.url.split('?')[0],
        error_code: errorCode,
        provider: res.locals.provider || null,
        model: res.locals.model || null,
        status,
        duration_ms,
        queued_ms: res.locals.queued_ms ?? null,
        tokens: billableTokens(usage),
        cost_usd: res.locals.cost_usd ?? null,
        cost_estimate_usd: res.locals.cost_estimate_usd ?? null,
        tokens_in: usage?.input_tokens ?? null,
        tokens_out: usage?.output_tokens ?? null,
        cache_write_tokens: usage?.cache_creation_input_tokens ?? null,
        cache_read_tokens: usage?.cache_read_input_tokens ?? null,
        ttft_ms: reqMetrics.ttft_ms ?? null,
        api_ms: reqMetrics.api_ms ?? null,
        upstream_model: reqMetrics.upstream_model ?? null,
        streamed: res.locals.streamed ? 1 : 0,
        api_error_status: reqMetrics.api_error_status ?? null,
      });
    }
  }

  res.on('finish', () => record());
  res.on('close', () => {
    if (!res.writableFinished) record({ aborted: true });
  });

  next();
}

module.exports = { requestLogger };
