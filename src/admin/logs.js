'use strict';

const { Router } = require('express');
const { getDb, insertAuditLog } = require('../db');
const { sendError, invalidRequest } = require('../errors');
const { monthStartUtc, toSqliteDatetime } = require('../lib/time');

const router = Router();

const { LOG_FIELDS } = require('../db/request-logs');

const LOG_COLUMNS = ['id', ...LOG_FIELDS, 'created_at'].join(', ');

function buildWhereClause(query, db) {
  const conditions = [];
  const params = [];

  if (query.provider) {
    conditions.push('provider = ?');
    params.push(query.provider);
  }
  if (query.client) {
    conditions.push('client_name = ?');
    params.push(query.client);
  }
  if (query.model) {
    conditions.push('(model = ? OR upstream_model = ?)');
    params.push(query.model, query.model);
  }
  if (query.error_code) {
    conditions.push('error_code = ?');
    params.push(query.error_code);
  }
  if (query.status) {
    const s = String(query.status).toLowerCase();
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
    if (query[name] && db && db.prepare('SELECT datetime(?) AS d').get(String(query[name])).d === null) {
      return { error: `Filter "${name}" must be an ISO 8601 date or date-time` };
    }
  }
  if (query.from) {
    conditions.push('created_at >= datetime(?)');
    params.push(query.from);
  }
  if (query.to) {
    // A bare date means the whole of that day, not its first second.
    const dateOnly = /^\d{4}-\d{2}-\d{2}$/.test(query.to);
    conditions.push(dateOnly ? "created_at < datetime(?, '+1 day')" : 'created_at <= datetime(?)');
    params.push(query.to);
  }

  const where = conditions.length > 0 ? `WHERE ${conditions.join(' AND ')}` : '';
  return { where, params };
}

function csvEscape(value) {
  if (value == null) return '';
  let str = String(value);
  // Prevent formula injection
  if (/^[=+\-@]/.test(str)) str = "'" + str;
  // Quote if contains comma, quote, or newline
  if (/[",\n\r]/.test(str)) {
    str = '"' + str.replace(/"/g, '""') + '"';
  }
  return str;
}

router.get('/logs/export', (req, res) => {
  const db = getDb();
  const { where, params, error } = buildWhereClause(req.query, db);
  if (error) return sendError(res, invalidRequest(error), req.requestId);

  const timestamp = new Date().toISOString().replace(/[:.]/g, '-').slice(0, 19);
  res.set('Content-Type', 'text/csv; charset=utf-8');
  res.set('Content-Disposition', `attachment; filename="shellm-logs-${timestamp}.csv"`);

  const header = LOG_COLUMNS.replace(/ /g, '');
  res.write(header + '\n');

  if (!db) return res.end();

  const rows = db.prepare(
    `SELECT ${LOG_COLUMNS} FROM request_logs ${where} ORDER BY id DESC`
  ).all(...params);

  const fields = header.split(',');
  for (const row of rows) {
    res.write(fields.map((f) => csvEscape(row[f])).join(',') + '\n');
  }
  res.end();
});

router.get('/logs', (req, res) => {
  const db = getDb();
  if (!db) return res.json({ logs: [], total: 0, limit: 50, offset: 0 });

  const limit = Math.min(Math.max(parseInt(req.query.limit, 10) || 50, 1), 200);
  const offset = Math.max(parseInt(req.query.offset, 10) || 0, 0);
  const { where, params, error } = buildWhereClause(req.query, db);
  if (error) return sendError(res, invalidRequest(error), req.requestId);

  const total = db.prepare(`SELECT COUNT(*) as count FROM request_logs ${where}`).get(...params).count;

  const logs = db.prepare(
    `SELECT ${LOG_COLUMNS} FROM request_logs ${where} ORDER BY id DESC LIMIT ? OFFSET ?`
  ).all(...params, limit, offset);

  res.json({ logs, total, limit, offset });
});

// A key's monthly spend is summed from these rows (ADR-0013), so the rows that make it up survive
// the clear: deleting them would hand every capped key its budget back.
const SPEND_ROW = 'client_id IS NOT NULL AND COALESCE(cost_usd, cost_estimate_usd) IS NOT NULL AND created_at >= ?';

router.delete('/logs', (req, res) => {
  const db = getDb();
  if (!db) return res.json({ deleted: 0, kept: 0 });

  const since = toSqliteDatetime(monthStartUtc());
  const { deleted, kept } = db.transaction(() => ({
    deleted: db.prepare(`DELETE FROM request_logs WHERE NOT (${SPEND_ROW})`).run(since).changes,
    kept: db.prepare('SELECT COUNT(*) AS count FROM request_logs').get().count,
  }))();
  insertAuditLog({ action: 'cleared', resource: 'logs', resource_id: '*', details: JSON.stringify({ deleted, kept }) });
  res.json({ deleted, kept });
});

module.exports = router;
