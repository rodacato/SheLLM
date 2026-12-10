'use strict';

const { getDb } = require('./connection');

const AUDIT_RETENTION_DAYS = 90;

function insertAuditLog({ action, resource, resource_id = null, details = null }) {
  const db = getDb();
  if (!db) return;
  db.prepare('INSERT INTO admin_audit_logs (action, resource, resource_id, details) VALUES (?, ?, ?, ?)')
    .run(action, resource, resource_id, details);
}

function getAuditLogs({ limit = 100, resource_id = null } = {}) {
  const db = getDb();
  if (!db) return [];
  if (resource_id != null && resource_id !== '') {
    return db.prepare('SELECT * FROM admin_audit_logs WHERE resource_id = ? ORDER BY id DESC LIMIT ?').all(resource_id, limit);
  }
  return db.prepare('SELECT * FROM admin_audit_logs ORDER BY id DESC LIMIT ?').all(limit);
}

function pruneOldAuditLogs(days = AUDIT_RETENTION_DAYS) {
  const db = getDb();
  if (!db) return 0;
  return db.prepare("DELETE FROM admin_audit_logs WHERE created_at < datetime('now', ?)").run(`-${days} days`).changes;
}

module.exports = { insertAuditLog, getAuditLogs, pruneOldAuditLogs, AUDIT_RETENTION_DAYS };
