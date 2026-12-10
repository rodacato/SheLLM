'use strict';

const { getDb } = require('./connection');
const { toInstant } = require('../lib/time');

const LOGGED = "created_at >= datetime('now', ?)";

// Beside the reported cost, never summed into it (ADR-0012).
const estimated = (prefix = '') => `SUM(CASE WHEN ${prefix}cost_estimate_usd IS NOT NULL THEN 1 ELSE 0 END) AS estimated_requests,
      COALESCE(ROUND(SUM(${prefix}cost_estimate_usd), 4), 0) AS cost_estimate_usd`;

function summary(interval) {
  const db = getDb();
  if (!db) return null;
  return db.prepare(`
    SELECT
      COUNT(*) AS total_requests,
      COALESCE(SUM(tokens), 0) AS total_tokens,
      COALESCE(SUM(tokens_in), 0) AS tokens_in,
      COALESCE(SUM(tokens_out), 0) AS tokens_out,
      COALESCE(SUM(cache_write_tokens), 0) AS cache_write_tokens,
      COALESCE(SUM(cache_read_tokens), 0) AS cache_read_tokens,
      COALESCE(ROUND(SUM(cost_usd), 4), 0) AS total_cost_usd,
      COALESCE(ROUND(AVG(duration_ms)), 0) AS avg_duration_ms
    FROM request_logs
    WHERE ${LOGGED}
  `).get(interval);
}

function activeClientsCount() {
  const db = getDb();
  if (!db) return 0;
  return db.prepare('SELECT COUNT(*) AS count FROM clients WHERE active = 1').get().count;
}

// SQLite has no percentile function and no extensions are loaded, so the value is read by
// offset. Ordering excludes nulls, which is why the offset counts the same filtered set.
function percentile(column, fraction, { interval, extraWhere = '' }) {
  const where = `${LOGGED} AND ${column} IS NOT NULL${extraWhere ? ` AND ${extraWhere}` : ''}`;
  const row = getDb().prepare(`
    SELECT ${column} AS value FROM request_logs
    WHERE ${where}
    ORDER BY ${column}
    LIMIT 1 OFFSET (
      SELECT CAST((COUNT(*) - 1) * ? AS INTEGER) FROM request_logs WHERE ${where}
    )
  `).get(interval, fraction, interval);
  return row ? row.value : null;
}

function percentiles(column, options) {
  return {
    p50: percentile(column, 0.5, options),
    p95: percentile(column, 0.95, options),
    p99: percentile(column, 0.99, options),
  };
}

function percentilesFromValues(values) {
  if (values.length === 0) return { p50: null, p95: null, p99: null };
  values.sort((a, b) => a - b);
  const at = (fraction) => values[Math.trunc((values.length - 1) * fraction)];
  return {
    p50: at(0.5),
    p95: at(0.95),
    p99: at(0.99),
  };
}

// The only split that is exact: queueing is part of duration, so execution is the remainder.
// api_ms and ttft_ms come from the CLI and may overlap each other across internal retries —
// they are reported, never subtracted.
function latencyLayers(interval) {
  const rows = getDb().prepare(`
    SELECT duration_ms, queued_ms, api_ms, ttft_ms
    FROM request_logs
    WHERE ${LOGGED}
      AND (duration_ms IS NOT NULL OR queued_ms IS NOT NULL OR api_ms IS NOT NULL OR ttft_ms IS NOT NULL)
  `).all(interval);

  const total = [];
  const queued = [];
  const execution = [];
  const api = [];
  const ttft = [];

  for (const row of rows) {
    if (row.duration_ms !== null) {
      total.push(row.duration_ms);
      execution.push(row.duration_ms - (row.queued_ms ?? 0));
    }
    if (row.queued_ms !== null) queued.push(row.queued_ms);
    if (row.api_ms !== null) api.push(row.api_ms);
    if (row.ttft_ms !== null) ttft.push(row.ttft_ms);
  }

  return {
    total_ms: percentilesFromValues(total),
    queued_ms: percentilesFromValues(queued),
    execution_ms: percentilesFromValues(execution),
    api_ms: percentilesFromValues(api),
    ttft_ms: percentilesFromValues(ttft),
  };
}

// What the window actually covers. The pruner bounds it on the left, so the honest left edge is
// the oldest row that survived, not the retention limit — 22 empty days are not a measurement.
function windowBounds(interval) {
  const row = getDb().prepare(`
    SELECT MIN(created_at) AS first_request_at, MAX(created_at) AS last_request_at, COUNT(*) AS requests
    FROM request_logs
    WHERE ${LOGGED}
  `).get(interval);
  return row || { first_request_at: null, last_request_at: null, requests: 0 };
}

// A window cannot have observed more than `uptimeHours`, so a gateway up eighteen hours does not
// divide a week of quiet into its burn rate — windowBounds states the same rule for the left edge.
function usageWindow(hours, uptimeHours = hours) {
  const interval = `-${hours} hours`;
  const row = getDb().prepare(`
    SELECT
      COUNT(*) AS requests,
      COALESCE(SUM(tokens), 0) AS tokens,
      COALESCE(SUM(cache_read_tokens), 0) AS cache_read_tokens,
      SUM(CASE WHEN cost_usd IS NOT NULL THEN 1 ELSE 0 END) AS priced_requests,
      COALESCE(ROUND(SUM(cost_usd), 4), 0) AS cost_usd,
      ${estimated()}
    FROM request_logs
    WHERE ${LOGGED}
  `).get(interval);

  const observed = Math.min(hours, Math.max(uptimeHours, 0));

  return {
    hours,
    observed_hours: Math.round(observed * 100) / 100,
    ...row,
    cost_per_hour: observed ? Math.round((row.cost_usd / observed) * 10000) / 10000 : 0,
    requests_per_minute: observed ? Math.round((row.requests / (observed * 60)) * 100) / 100 : 0,
  };
}

function usageByProvider(interval) {
  return getDb().prepare(`
    SELECT
      provider,
      COUNT(*) AS requests,
      COALESCE(SUM(tokens), 0) AS tokens,
      SUM(CASE WHEN cost_usd IS NOT NULL THEN 1 ELSE 0 END) AS priced_requests,
      COALESCE(ROUND(SUM(cost_usd), 4), 0) AS cost_usd,
      ${estimated()}
    FROM request_logs
    WHERE ${LOGGED} AND provider IS NOT NULL
    GROUP BY provider
    ORDER BY requests DESC
  `).all(interval);
}

// The CLI reports the model it actually ran; the caller's alias is kept for the rows that
// predate that column, so a default-model request is not filed as an empty name.
function byModel(interval) {
  return getDb().prepare(`
    SELECT
      COALESCE(upstream_model, model, '(unknown)') AS model,
      COUNT(*) AS requests,
      COALESCE(SUM(tokens), 0) AS tokens,
      SUM(CASE WHEN cost_usd IS NOT NULL THEN 1 ELSE 0 END) AS priced_requests,
      COALESCE(ROUND(SUM(cost_usd), 4), 0) AS cost_usd,
      ${estimated()},
      COALESCE(ROUND(AVG(duration_ms)), 0) AS avg_duration_ms,
      SUM(CASE WHEN status >= 400 THEN 1 ELSE 0 END) AS errors
    FROM request_logs
    WHERE ${LOGGED}
    GROUP BY COALESCE(upstream_model, model, '(unknown)')
    ORDER BY requests DESC
  `).all(interval);
}

function byClient(interval) {
  return getDb().prepare(`
    SELECT
      COALESCE(client_name, '(unknown)') AS client_name,
      COUNT(*) AS requests,
      COALESCE(SUM(tokens), 0) AS tokens,
      SUM(CASE WHEN cost_usd IS NOT NULL THEN 1 ELSE 0 END) AS priced_requests,
      COALESCE(ROUND(SUM(cost_usd), 4), 0) AS cost_usd,
      ${estimated()},
      SUM(CASE WHEN status >= 400 THEN 1 ELSE 0 END) AS errors,
      MAX(created_at) AS last_seen_at
    FROM request_logs
    WHERE ${LOGGED}
    GROUP BY COALESCE(client_name, '(unknown)')
    ORDER BY requests DESC
  `).all(interval);
}

// Per-key usage, matched by id alone. Matching by name is what let a recreated key inherit the
// history of the one it replaced; migration 016 backfilled the rows that predate the column.
function usageByKey(interval) {
  return getDb().prepare(`
    SELECT
      c.id,
      COUNT(r.id) AS requests,
      COALESCE(SUM(r.tokens), 0) AS tokens,
      SUM(CASE WHEN r.cost_usd IS NOT NULL THEN 1 ELSE 0 END) AS priced_requests,
      COALESCE(ROUND(SUM(r.cost_usd), 4), 0) AS cost_usd,
      ${estimated('r.')},
      SUM(CASE WHEN r.status >= 400 THEN 1 ELSE 0 END) AS errors,
      MAX(r.created_at) AS last_used_at
    FROM clients c
    LEFT JOIN request_logs r
      ON r.client_id = c.id
      AND r.${LOGGED}
    GROUP BY c.id
  `).all(interval);
}

function byStatusCode(interval) {
  return getDb().prepare(`
    SELECT status, COUNT(*) AS count
    FROM request_logs
    WHERE ${LOGGED} AND status IS NOT NULL
    GROUP BY status
    ORDER BY count DESC
  `).all(interval);
}

// A usage limit is observed, never estimated: the CLI reports it and the row keeps the code.
// The status-code counters said how many failed and nothing else. Grouping adds the four things
// the count cannot answer: when, whose, which route and what the caller was told.
function errorBreakdown(interval, limit = 20) {
  return getDb().prepare(`
    SELECT
      status,
      COALESCE(error_code, '(none)') AS error_code,
      COALESCE(client_name, '(unauthenticated)') AS client_name,
      COALESCE(upstream_model, model, '-') AS model,
      COALESCE(path, '-') AS path,
      COUNT(*) AS count,
      MAX(created_at) AS last_seen_at
    FROM request_logs
    WHERE ${LOGGED} AND status >= 400
    -- By position: a column name here binds to the raw column, not the COALESCE alias above.
    GROUP BY 1, 2, 3, 4, 5
    ORDER BY last_seen_at DESC, count DESC
    LIMIT ?
  `).all(interval, limit);
}

// Counted apart from the breakdown, which is cut at its limit: a failure with no client is a
// request without a valid key, which on a public URL is mostly not one of the operator's apps.
function unauthenticatedErrors(interval) {
  return getDb().prepare(`
    SELECT COUNT(*) AS count
    FROM request_logs
    WHERE ${LOGGED} AND status >= 400 AND client_name IS NULL
  `).get(interval).count;
}

// Only a 429 that came from a provider counts: the gateway's own (client rate limit, full queue,
// too many streams) is rejected before any provider is chosen, so its row has no provider. The
// banner clears as soon as that provider answers a request again.
function limitState(interval) {
  const row = getDb().prepare(`
    SELECT created_at, provider, api_error_status, status
    FROM request_logs AS hit
    WHERE ${LOGGED} AND provider IS NOT NULL AND (api_error_status = 429 OR status = 429)
      AND NOT EXISTS (
        SELECT 1 FROM request_logs AS ok
        WHERE ok.provider = hit.provider AND ok.id > hit.id AND ok.status < 400
      )
    ORDER BY id DESC
    LIMIT 1
  `).get(interval);
  if (!row) return null;
  return { since: row.created_at, provider: row.provider, status: row.api_error_status || row.status };
}

const HOUR_MS = 3600000;

const floorHour = (ms) => Math.floor(ms / HOUR_MS) * HOUR_MS;

// Grouping only returns hours that have rows, so without these the chart gave a quiet hour no
// width at all — a one-hour spike and an overnight silence sat the same distance apart.
function fillQuietHours(rows, endMs) {
  if (rows.length === 0) return [];
  const byHour = new Map(rows.map((r) => [Date.parse(r.bucket_at), r]));
  const start = Math.min(...byHour.keys());
  const end = Math.max(floorHour(endMs), start);

  const filled = [];
  for (let at = start; at <= end; at += HOUR_MS) {
    filled.push(byHour.get(at) || {
      bucket_at: new Date(at).toISOString(),
      requests: 0, errors: 0, cost: 0, avg_duration_ms: 0, avg_queued_ms: 0,
    });
  }
  return filled;
}

// Hourly, always. The bucket leaves here as an instant: the naive string it used to return was
// UTC with nothing saying so, and the page read it as local time.
function timeline(interval, now = Date.now()) {
  const rows = getDb().prepare(`
    SELECT
      strftime('%Y-%m-%d %H:00', created_at) AS bucket,
      COUNT(*) AS requests,
      SUM(CASE WHEN status >= 400 THEN 1 ELSE 0 END) AS errors,
      COALESCE(ROUND(SUM(cost_usd), 4), 0) AS cost,
      COALESCE(ROUND(AVG(duration_ms)), 0) AS avg_duration_ms,
      COALESCE(ROUND(AVG(queued_ms)), 0) AS avg_queued_ms
    FROM request_logs
    WHERE ${LOGGED}
    GROUP BY bucket
    ORDER BY bucket
  `).all(interval);

  const marked = rows.map(({ bucket, ...rest }) => ({
    bucket_at: new Date(Date.parse(toInstant(bucket))).toISOString(),
    ...rest,
  }));
  return fillQuietHours(marked, now);
}

// Every request in the period, for the scatter the sparkline replaces. Capped: at this
// volume the honest chart is one mark per request, but the page must not carry a month of them.
function recentRequestsTotal(interval) {
  return getDb().prepare(`
    SELECT COUNT(*) AS count FROM request_logs
    WHERE ${LOGGED} AND duration_ms IS NOT NULL
  `).get(interval).count;
}

function recentRequests(interval, limit = 500) {
  return getDb().prepare(`
    SELECT created_at, duration_ms, queued_ms, status, COALESCE(upstream_model, model) AS model
    FROM request_logs
    WHERE ${LOGGED} AND duration_ms IS NOT NULL
    ORDER BY id DESC
    LIMIT ?
  `).all(interval, limit);
}

module.exports = {
  summary,
  activeClientsCount,
  percentile,
  percentiles,
  latencyLayers,
  windowBounds,
  usageWindow,
  usageByProvider,
  byModel,
  byClient,
  usageByKey,
  byStatusCode,
  errorBreakdown,
  unauthenticatedErrors,
  limitState,
  timeline,
  recentRequests,
  recentRequestsTotal,
};
