'use strict';

const { spawn } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { buildSafeEnv, execute } = require('./base');

const LIST_TIMEOUT_MS = 25_000;
const MAX_OUTPUT = 1024 * 1024; // 1MB cap on stdout

function killGroup(child, signal) {
  if (child.pid) {
    try {
      process.kill(-child.pid, signal);
      return;
    } catch { /* fall back to direct child kill */ }
  }
  try { child.kill(signal); } catch { /* already exited */ }
}

// The app server speaks newline-delimited JSON-RPC over stdio and answers nothing until it has
// been initialized, so a caller cannot simply pipe one request in and read one line out.
function appServerCall(method, { env, timeout = LIST_TIMEOUT_MS } = {}) {
  return new Promise((resolve) => {
    let workdir;
    try {
      workdir = fs.mkdtempSync(path.join(os.tmpdir(), 'shellm-'));
    } catch {
      return resolve(null);
    }

    let workdirCleaned = false;
    const cleanupWorkdir = () => {
      if (workdirCleaned) return;
      workdirCleaned = true;
      fs.rm(workdir, { recursive: true, force: true }, () => {});
    };

    let child;
    try {
      child = spawn('codex', ['app-server'], {
        stdio: ['pipe', 'pipe', 'ignore'],
        cwd: workdir,
        env: buildSafeEnv(env),
        detached: true,
      });
    } catch {
      workdirCleaned = true;
      fs.rmSync(workdir, { recursive: true, force: true });
      return resolve(null);
    }

    child.stdout.setEncoding('utf8');

    let buffer = '';
    let totalBytes = 0;
    let settled = false;
    let sendTimer = null;

    const finish = (value) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      clearTimeout(sendTimer);
      killGroup(child, 'SIGKILL');
      resolve(value);
    };

    const timer = setTimeout(() => finish(null), timeout);
    timer.unref();

    child.on('error', () => {
      if (!child.pid) cleanupWorkdir();
      finish(null);
    });
    child.on('close', () => {
      cleanupWorkdir();
      finish(null);
    });
    child.stdin.on('error', () => finish(null));
    child.stdout.on('data', (chunk) => {
      totalBytes += Buffer.byteLength(chunk, 'utf8');
      if (totalBytes > MAX_OUTPUT) {
        finish(null);
        return;
      }
      buffer += chunk;
      const lines = buffer.split('\n');
      buffer = lines.pop();
      for (const line of lines) {
        let msg;
        try { msg = JSON.parse(line); } catch { continue; }
        if (msg.id === 1) finish(msg.result ?? null);
      }
    });

    const send = (id, name, params = {}) => {
      try {
        child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id, method: name, params })}\n`);
      } catch {
        finish(null);
      }
    };

    send(0, 'initialize', { clientInfo: { name: 'shellm', title: 'SheLLM', version: '1' } });
    sendTimer = setTimeout(() => { if (!settled) send(1, method); }, 1500);
    sendTimer.unref();
  });
}

function codexEntry(model) {
  return {
    id: `codex-${model.id}`,
    label: model.displayName || model.id,
    description: model.description || null,
    isDefault: Boolean(model.isDefault),
    retiresAt: model.upgradeInfo?.retirementAt
      ? new Date(model.upgradeInfo.retirementAt * 1000).toISOString().slice(0, 10)
      : null,
    upgradeTo: model.upgrade ? `codex-${model.upgrade}` : null,
    reasoningEfforts: (model.supportedReasoningEfforts || []).map((e) => e.reasoningEffort).filter(Boolean),
    defaultReasoningEffort: model.defaultReasoningEffort || null,
    inputModalities: model.inputModalities || null,
  };
}

async function listCodexModels({ env } = {}) {
  const result = await appServerCall('model/list', { env });
  const data = result?.data;
  if (!Array.isArray(data) || data.length === 0) return null;
  return data.filter((m) => m && m.id && !m.hidden).map(codexEntry);
}

// `/model` is answered by the CLI itself rather than by the API, so this costs no tokens. Its one
// line carries the aliases; a `[1m]` entry is the 1M-context variant of a model already listed,
// so it marks that model rather than listing one of its own.
const AVAILABLE = /Available:\s*([^.]+?)(?:,\s*or a full model ID)?\s*\./;

function parseClaudeModels(stdout) {
  const match = AVAILABLE.exec(String(stdout));
  if (!match) return null;
  const all = match[1].split(',').map((s) => s.trim()).filter(Boolean);
  const longContext = new Set(all.filter((s) => s.endsWith('[1m]')).map((s) => s.slice(0, -'[1m]'.length)));
  const aliases = all.filter((s) => !s.endsWith('[1m]'));
  if (aliases.length === 0) return null;
  return aliases.map((alias) => ({
    id: `claude-${alias}`,
    label: alias,
    description: null,
    isDefault: false,
    retiresAt: null,
    upgradeTo: null,
    longContext: longContext.has(alias),
  }));
}

async function listClaudeModels({ env, run = execute } = {}) {
  try {
    const { stdout } = await run('claude', [
      '-p', '--strict-mcp-config', '--settings', '{"disableAllHooks":true}', '/model',
    ], { timeout: LIST_TIMEOUT_MS, env });
    return parseClaudeModels(stdout);
  } catch {
    return null;
  }
}

module.exports = { listCodexModels, listClaudeModels, parseClaudeModels, appServerCall };
