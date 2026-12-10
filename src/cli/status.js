'use strict';

const { CONFIG_FILE } = require('./paths');
const config = require('../config');

const WILDCARD_LOOPBACK = { '0.0.0.0': '127.0.0.1', '::': '::1' };

function formatUrl(host) {
  const scheme = config.get('SHELLM_TLS_CERT') && config.get('SHELLM_TLS_KEY') ? 'https' : 'http';
  return `${scheme}://${host.includes(':') ? `[${host}]` : host}:${config.get('PORT')}`;
}

function baseUrl() {
  return formatUrl(config.get('HOST')[0]);
}

// Wildcard bind addresses are valid to advertise (e.g. `shellm init`), not to connect to.
function connectUrl() {
  const rawHost = config.get('HOST')[0];
  return formatUrl(WILDCARD_LOOPBACK[rawHost] || rawHost);
}

// What the running process says about itself: the build it serves and whether any provider can
// answer. `/health` is a constant and proves only that the port is open, so the updater asks this
// instead — authenticated with the admin credentials from the config file this command just read.
async function readServing() {
  const url = connectUrl();
  try {
    const live = await fetch(`${url}/health`, { signal: AbortSignal.timeout(3000) });
    if (!live.ok) return { reachable: false };
  } catch {
    return { reachable: false };
  }

  const password = config.get('SHELLM_ADMIN_PASSWORD');
  if (!password) return { reachable: true, verified: false };

  const user = config.get('SHELLM_ADMIN_USER') || 'admin';
  const auth = Buffer.from(`${user}:${password}`).toString('base64');
  try {
    const res = await fetch(`${url}/admin/health`, {
      headers: { Authorization: `Basic ${auth}` },
      signal: AbortSignal.timeout(15000),
    });
    if (!res.ok) return { reachable: true, verified: false, httpStatus: res.status, error: `/admin/health answered ${res.status}` };
    const health = await res.json();
    return {
      reachable: true,
      verified: true,
      status: health.status ?? null,
      commit: health.build?.commit ?? null,
      version: health.build?.version ?? null,
    };
  } catch (err) {
    return { reachable: true, verified: false, error: err.message };
  }
}

async function run(args = []) {
  require('dotenv').config({ path: CONFIG_FILE, quiet: true });

  if (args.includes('--json')) {
    console.log(JSON.stringify(await readServing()));
    return;
  }

  const url = connectUrl();

  let healthy = false;
  try {
    const res = await fetch(`${url}/health`, { signal: AbortSignal.timeout(3000) });
    healthy = res.ok;
  } catch {
    healthy = false;
  }

  if (!healthy) {
    console.log(`SheLLM is not responding on ${url}.`);
    console.log('');
    console.log('Start with:  shellm start');
    console.log('Or systemd:  sudo systemctl start shellm');
    console.log('Diagnose:    shellm doctor');
    process.exit(1);
  }

  console.log(`SheLLM is running on ${url}.`);
}

module.exports = { run, readServing, baseUrl, connectUrl };
