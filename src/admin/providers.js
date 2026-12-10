'use strict';

const { Router } = require('express');
const { sendError, invalidRequest } = require('../errors');
const {
  getProviders, getProvider,
  setProviderEnabled, updateProvider,
  getProviderLastUsage,
  insertAuditLog,
} = require('../db');
const { engines } = require('../routing');
const { getHealthStatus, runAllChecks } = require('../infra/health');
const { readCatalog } = require('../infra/model-catalog');
const { getCircuitState, resetCircuit } = require('../infra/circuit-breaker');
const logger = require('../lib/logger');

const router = Router();

// GET /admin/providers — enriched provider list with health + last usage + models
router.get('/providers', async (req, res) => {
  const dbProviders = getProviders();

  const lastUsageRows = getProviderLastUsage();
  const lastUsageMap = {};
  for (const row of lastUsageRows) lastUsageMap[row.provider] = row;

  let healthData = {};
  try {
    const health = await getHealthStatus();
    healthData = health.providers || {};
  } catch { /* ignore */ }

  const catalogs = Object.fromEntries(await Promise.all(
    dbProviders.map(async (p) => [p.name, await readCatalog(p.name)]),
  ));

  const result = dbProviders.map((p) => ({
    name: p.name,
    type: p.type,
    enabled: !!p.enabled,
    capabilities: p.capabilities,
    priority: p.priority,
    installed: healthData[p.name]?.installed ?? null,
    authenticated: healthData[p.name]?.authenticated ?? null,
    health_error: healthData[p.name]?.error || null,
    version: healthData[p.name]?.version || null,
    checked_at: healthData[p.name]?.checked_at || null,
    passed_at: healthData[p.name]?.passed_at || null,
    last_used_at: lastUsageMap[p.name]?.last_used_at || null,
    last_status: lastUsageMap[p.name]?.last_status || null,
    circuit: getCircuitState(p.name),
    login_help: engines[p.name]?.LOGIN_HELP || null,
    models: engines[p.name]?.models || [],
    catalog: catalogs[p.name],
  }));

  res.json({ providers: result });
});

// POST /admin/providers/check — probe every provider now and re-read its CLI version. The probes
// are the same ones the poll runs, so no quota is spent.
router.post('/providers/check', async (req, res) => {
  if (!(await runAllChecks())) {
    return sendError(res, { status: 409, code: 'check_in_progress', message: 'A check is already running' }, req.requestId);
  }
  insertAuditLog({ action: 'check', resource: 'provider', resource_id: '*', details: null });
  logger.info({ event: 'provider_checks_run' });
  res.json({ checked_at: new Date().toISOString() });
});

// POST /admin/providers/:name/circuit/reset — route to the provider now, for an operator who has
// fixed the cause, instead of waiting for a request to probe it.
router.post('/providers/:name/circuit/reset', (req, res) => {
  const { name } = req.params;
  if (!getProvider(name)) {
    return sendError(res, invalidRequest(`Unknown provider: ${name}`), req.requestId);
  }
  resetCircuit(name);
  insertAuditLog({ action: 'reset_circuit', resource: 'provider', resource_id: name, details: null });
  logger.info({ event: 'circuit_reset', provider: name });
  res.json({ circuit: getCircuitState(name) });
});

// PATCH /admin/providers/:name — update provider (enabled, capabilities, priority)
router.patch('/providers/:name', (req, res) => {
  const { name } = req.params;
  const body = req.body || {};

  const provider = getProvider(name);
  if (!provider) {
    return sendError(res, invalidRequest(`Unknown provider: ${name}`), req.requestId);
  }

  // Handle simple enabled toggle (backwards compatible)
  if (body.enabled !== undefined && Object.keys(body).length === 1) {
    const { enabled } = body;
    if (enabled !== 0 && enabled !== 1 && enabled !== true && enabled !== false) {
      return sendError(res, invalidRequest('Field "enabled" must be 0, 1, true, or false'), req.requestId);
    }
    const updated = setProviderEnabled(name, enabled);
    if (!updated) {
      return sendError(res, { status: 404, code: 'not_found', message: `Provider "${name}" not found` }, req.requestId);
    }
    insertAuditLog({ action: 'update', resource: 'provider', resource_id: name, details: JSON.stringify({ enabled: updated.enabled }) });
    logger.info({ event: 'provider_toggled', provider: name, enabled: !!updated.enabled });
    return res.json({ provider: { ...updated, enabled: !!updated.enabled } });
  }

  // General update (capabilities, priority, enabled)
  if (body.enabled !== undefined && ![0, 1, true, false].includes(body.enabled)) {
    return sendError(res, invalidRequest('Field "enabled" must be 0, 1, true, or false'), req.requestId);
  }
  if (body.priority !== undefined && !Number.isInteger(body.priority)) {
    return sendError(res, invalidRequest('Field "priority" must be an integer'), req.requestId);
  }
  if (body.capabilities !== undefined
    && (typeof body.capabilities !== 'object' || body.capabilities === null || Array.isArray(body.capabilities))) {
    return sendError(res, invalidRequest('Field "capabilities" must be an object'), req.requestId);
  }

  const fields = {};
  if (body.enabled !== undefined) fields.enabled = body.enabled ? 1 : 0;
  if (body.capabilities !== undefined) fields.capabilities = body.capabilities;
  if (body.priority !== undefined) fields.priority = body.priority;

  if (Object.keys(fields).length === 0) {
    return sendError(res, invalidRequest('No valid fields to update'), req.requestId);
  }

  const updated = updateProvider(name, fields);
  insertAuditLog({ action: 'update', resource: 'provider', resource_id: name, details: JSON.stringify(fields) });
  logger.info({ event: 'provider_updated', provider: name, fields: Object.keys(fields) });
  res.json({ provider: updated });
});

module.exports = router;
