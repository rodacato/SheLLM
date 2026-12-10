require('dotenv').config({ path: require('./cli/paths').CONFIG_FILE, quiet: true });

const http = require('node:http');
const https = require('node:https');
const { readFileSync } = require('node:fs');

const config = require('./config');
const logger = require('./lib/logger');
const { initDb, closeDb } = require('./db');

// Initialize SQLite (skip if already initialized, e.g. in tests)
initDb();

// Load app after DB is initialized
const app = require('./app');

// HTTP/1.1 over TLS. Express does not survive Node's http2 compat layer — an h2 request kills
// the process in IncomingMessage._read — so a browser that needs more than six connections to
// one host gets HTTP/2 from a reverse proxy, not from here. See docs/guides/usage.md.
function tlsOptions() {
  const cert = config.get('SHELLM_TLS_CERT');
  const key = config.get('SHELLM_TLS_KEY');
  if (!cert || !key) return null;
  return { cert: readFileSync(cert), key: readFileSync(key) };
}

function listen(tls, port, host, onListening) {
  const server = tls ? https.createServer(tls, app) : http.createServer(app);
  server.listen(port, host, () => {
    logger.info({ event: 'server_start', host, port: server.address().port, tls: Boolean(tls) });
    onListening(server);
  });
  return server;
}

const extraListeners = new WeakMap();

// The first address is the one returned and reported; the others listen on the port it got, which
// matters only when that port was 0. Closing the returned server closes them too.
function startServer({ port = config.get('PORT'), host = config.get('HOST') } = {}, onListening) {
  const tls = tlsOptions();
  const [primary, ...others] = [].concat(host);
  const extras = [];
  const server = listen(tls, port, primary, (listening) => {
    for (const address of others) extras.push(listen(tls, listening.address().port, address, () => {}));
    if (onListening) onListening(listening);
  });
  extraListeners.set(server, extras);
  server.on('close', () => extras.forEach((extra) => { if (extra.listening) extra.close(); }));
  return server;
}

function closeListener(listener) {
  return new Promise((resolve) => {
    if (listener.listening === false) { resolve(); return; }
    listener.close(() => resolve());
    listener.closeIdleConnections?.();
  });
}

// Graceful shutdown: drain in-flight requests before exiting
let shuttingDown = false;
let catalogInterval = null;
function gracefulShutdown(server, signal) {
  if (shuttingDown) {
    try { require('./providers/base').killActiveChildren?.('SIGKILL'); } catch { /* best-effort */ }
    process.exit(1);
    return;
  }
  shuttingDown = true;
  logger.info({ event: 'shutdown', signal });
  const { stopHealthPoller } = require('./infra/health');
  stopHealthPoller();
  if (catalogInterval) {
    clearInterval(catalogInterval);
    catalogInterval = null;
  }

  const extras = extraListeners.get(server) ?? [];
  const servers = [server, ...extras];

  // Force exit after 5s if connections don't drain
  const forceTimer = setTimeout(() => {
    try { require('./providers/base').killActiveChildren?.('SIGKILL'); } catch { /* best-effort on forced exit */ }
    try { closeDb(); } catch { /* best-effort on forced exit */ }
    shuttingDown = false;
    process.exit(1);
  }, 5000);
  forceTimer.unref();

  Promise.all(servers.map(closeListener)).then(() => {
    clearTimeout(forceTimer);
    try { require('./providers/base').killActiveChildren?.('SIGTERM'); } catch { /* best-effort */ }
    try {
      closeDb();
    } catch (err) {
      logger.error({ event: 'shutdown_db_error', err: err?.message || String(err) });
    }
    logger.info({ event: 'shutdown_complete' });
    shuttingDown = false;
    process.exit(0);
  });
}

// Only start listening when run directly (not when required for testing)
// /v1/models never waits on a CLI (ADR-0009), so the catalog is read here, off the request path,
// and again each time the cache would expire.
function warmModelCatalog() {
  const { readCatalog } = require('./infra/model-catalog');
  const warm = () => Promise.all(['claude', 'codex'].map((p) => readCatalog(p).catch(() => null)));
  warm();
  catalogInterval = setInterval(warm, config.get('SHELLM_MODEL_CATALOG_TTL_MS'));
  catalogInterval.unref();
}

async function boot({ port, host, onListening } = {}) {
  const { getHealthStatus, startHealthPoller } = require('./infra/health');

  // Startup health gate: warn about unhealthy providers, then proceed
  try {
    const health = await getHealthStatus();
    for (const [name, status] of Object.entries(health.providers || {})) {
      if (!status.authenticated) {
        logger.warn({ event: 'startup_provider_warning', provider: name, installed: status.installed, authenticated: false, error: status.error || null });
      }
    }
  } catch (err) {
    logger.warn({ event: 'startup_health_check_failed', err: err?.message || String(err) });
  }

  const server = startServer({ port, host }, (listening) => {
    startHealthPoller();
    if (onListening) onListening(listening);
  });
  warmModelCatalog();

  process.on('SIGTERM', () => gracefulShutdown(server, 'SIGTERM'));
  process.on('SIGINT', () => gracefulShutdown(server, 'SIGINT'));
  return server;
}

if (require.main === module) {
  boot().catch((err) => {
    logger.error({ event: 'server_boot_failed', err: err?.message || String(err) });
    process.exit(1);
  });
}

// Export app, gracefulShutdown, startServer and boot for CLI foreground mode
module.exports = app;
module.exports.gracefulShutdown = gracefulShutdown;
module.exports.startServer = startServer;
module.exports.boot = boot;
