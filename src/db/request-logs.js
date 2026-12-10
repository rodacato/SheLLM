'use strict';

const { getDb } = require('./connection');
const { monthStartUtc, toSqliteDatetime } = require('../lib/time');

// The pruner is what makes "everything there is" a bounded window, so the dashboard reads
// its span from here. 31 so a key's monthly spend never loses the first day of a long month.
const RETENTION_DAYS = 31;

const LOG_FIELDS = [
  'request_id', 'client_name', 'provider', 'model', 'status', 'duration_ms', 'queued_ms',
  'tokens', 'cost_usd', 'cost_estimate_usd', 'tokens_in', 'tokens_out', 'cache_write_tokens', 'cache_read_tokens',
  'ttft_ms', 'api_ms', 'upstream_model', 'streamed', 'api_error_status',
  'method', 'path', 'error_code', 'client_id',
];

const LOG_COLUMNS = ['id', ...LOG_FIELDS, 'created_at'].join(', ');

// A key's monthly spend is summed from these rows (ADR-0013), so the rows that make it up survive
// the clear: deleting them would hand every capped key its budget back.
const SPEND_ROW = 'client_id IS NOT NULL AND COALESCE(cost_usd, cost_estimate_usd) IS NOT NULL AND created_at >= ?';

function buildLogWhereClause(filters, db) {
  const conditions = [];
  const params = [];

  for (const name of ['provider', 'client', 'model', 'error_code', 'from', 'to']) {
    if (filters[name] !== undefined && typeof filters[name] !== 'string') {
      return { error: `Filter "${name}" must be a single string value` };
    }
  }
  if (filters.status !== undefined && typeof filters.status !== 'string' && typeof filters.status !== 'number') {
    return { error: 'Filter "status" must be a class (5 or 5xx) or a code (502)' };
  }

  if (filters.provider) {
    conditions.push('provider = ?');
    params.push(filters.provider);
  }
  if (filters.client) {
    conditions.push('client_name = ?');
    params.push(filters.client);
  }
  if (filters.model) {
    conditions.push('(model = ? OR upstream_model = ?)');
    params.push(filters.model, filters.model);
  }
  if (filters.error_code) {
    conditions.push('error_code = ?');
    params.push(filters.error_code);
  }
  if (filters.status) {
    const s = String(filters.status).toLowerCase();
    if (/^\d(xx)?$/.test(s)) {
      const base = parseInt(s[0], 10) * 100;
      conditions.push('status >= ? AND status < ?');
      params.push(base, base + 100);
    } else if (/^\d{3}$/.test(s)) {
      conditions.push('status = ?');
      params.push(parseInt(s, 10));
    } else {
      return { error: 'Filter "status" must be a class (5 or 5xx) or a code (502)' };
    }
  }
  // created_at is SQLite's 'YYYY-MM-DD HH:MM:SS' in UTC; datetime() brings ISO 8601 input to it, and
  // answers NULL for anything else, which would silently match no row.
  for (const name of ['from', 'to']) {
    if (filters[name] && db && db.prepare('SELECT datetime(?) AS d').get(String(filters[name])).d === null) {
      return { error: `Filter "${name}" must be an ISO 8601 date or date-time` };
    }
  }
  if (filters.from) {
    conditions.push('created_at >= datetime(?)');
    params.push(filters.from);
  }
  if (filters.to) {
    // A bare date means the whole of that day, not its first second.
    const dateOnly = /^\d{4}-\d{2}-\d{2}$/.test(filters.to);
    conditions.push(dateOnly ? "created_at < datetime(?, '+1 day')" : 'created_at <= datetime(?)');
    params.push(filters.to);
  }

  const where = conditions.length > 0 ? `WHERE ${conditions.join(' AND ')}` : '';
  return { where, params };
}

function insertRequestLog(entry) {
  const db = getDb();
  const values = Object.fromEntries(LOG_FIELDS.map((f) => [f, entry[f] ?? null]));
  db.prepare(`
    INSERT INTO request_logs (${LOG_FIELDS.join(', ')})
    VALUES (${LOG_FIELDS.map((f) => '@' + f).join(', ')})
  `).run(values);
}

function queryRequestLogs(filters = {}, { limit = 50, offset = 0 } = {}) {
  const db = getDb();
  if (!db) return { logs: [], total: 0 };

  const { where, params, error } = buildLogWhereClause(filters, db);
  if (error) return { error };

  const total = db.prepare(`SELECT COUNT(*) AS count FROM request_logs ${where}`).get(...params).count;
  const logs = db.prepare(
    `SELECT ${LOG_COLUMNS} FROM request_logs ${where} ORDER BY id DESC LIMIT ? OFFSET ?`
  ).all(...params, limit, offset);

  return { logs, total };
}

function iterateRequestLogs(filters = {}) {
  const db = getDb();
  const { where, params, error } = buildLogWhereClause(filters, db);
  if (error) return { error };
  if (!db) return { rows: [][Symbol.iterator]() };

  const rows = db.prepare(
    `SELECT ${LOG_COLUMNS} FROM request_logs ${where} ORDER BY id DESC`
  ).iterate(...params);

  return { rows };
}

function clearRequestLogs(now = new Date()) {
  const db = getDb();
  if (!db) return null;

  const since = toSqliteDatetime(monthStartUtc(now));
  return db.transaction(() => ({
    deleted: db.prepare(`DELETE FROM request_logs WHERE NOT (${SPEND_ROW})`).run(since).changes,
    kept: db.prepare('SELECT COUNT(*) AS count FROM request_logs').get().count,
  }))();
}

function pruneOldLogs(days = RETENTION_DAYS) {
  const db = getDb();
  if (!db) return;
  db.prepare("DELETE FROM request_logs WHERE created_at < datetime('now', ?)").run(`-${days} days`);
}

// Reported and estimated cost together: ADR-0012 writes an estimate only where none was reported.
function spentThisMonth(clientId, now = new Date()) {
  const since = toSqliteDatetime(monthStartUtc(now));
  const row = getDb().prepare(`
    SELECT COALESCE(SUM(COALESCE(cost_usd, cost_estimate_usd)), 0) AS spent
    FROM request_logs
    WHERE client_id = ? AND created_at >= ?
  `).get(clientId, since);
  return row.spent;
}

function pruneExpiredKeys() {
  const db = getDb();
  if (!db) return;
  db.prepare("UPDATE clients SET active = 0 WHERE expires_at IS NOT NULL AND datetime(expires_at) < datetime('now') AND active = 1").run();
}

module.exports = {
  insertRequestLog,
  queryRequestLogs,
  iterateRequestLogs,
  clearRequestLogs,
  pruneOldLogs,
  pruneExpiredKeys,
  spentThisMonth,
  LOG_FIELDS,
  RETENTION_DAYS,
};
