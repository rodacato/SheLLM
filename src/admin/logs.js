'use strict';

const { Router } = require('express');
const {
  queryRequestLogs,
  iterateRequestLogs,
  clearRequestLogs,
  insertAuditLog,
  LOG_FIELDS,
} = require('../db');
const { sendError, invalidRequest } = require('../errors');

const router = Router();

const LOG_EXPORT_FIELDS = ['id', ...LOG_FIELDS, 'created_at'];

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
  const { rows, error } = iterateRequestLogs(req.query);
  if (error) return sendError(res, invalidRequest(error), req.requestId);

  const timestamp = new Date().toISOString().replace(/[:.]/g, '-').slice(0, 19);
  res.set('Content-Type', 'text/csv; charset=utf-8');
  res.set('Content-Disposition', `attachment; filename="shellm-logs-${timestamp}.csv"`);

  res.write(LOG_EXPORT_FIELDS.join(',') + '\n');
  for (const row of rows) {
    res.write(LOG_EXPORT_FIELDS.map((f) => csvEscape(row[f])).join(',') + '\n');
  }
  res.end();
});

router.get('/logs', (req, res) => {
  const limit = Math.min(Math.max(parseInt(req.query.limit, 10) || 50, 1), 200);
  const offset = Math.max(parseInt(req.query.offset, 10) || 0, 0);
  const result = queryRequestLogs(req.query, { limit, offset });
  if (result.error) return sendError(res, invalidRequest(result.error), req.requestId);

  res.json({ logs: result.logs, total: result.total, limit, offset });
});

router.delete('/logs', (req, res) => {
  const result = clearRequestLogs();
  if (!result) return res.json({ deleted: 0, kept: 0 });

  insertAuditLog({ action: 'cleared', resource: 'logs', resource_id: '*', details: JSON.stringify(result) });
  res.json(result);
});

module.exports = router;
