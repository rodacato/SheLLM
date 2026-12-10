const { spawn } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const config = require('../config');

function getTimeoutMs() {
  return config.get('TIMEOUT_MS');
}
const MAX_OUTPUT = 1024 * 1024; // 1MB cap on stdout/stderr

/**
 * Minimal safe environment for child processes.
 * Only passes PATH, HOME, TMPDIR, and NO_COLOR by default.
 * Provider-specific vars are merged from the `env` option.
 */
const BASE_ENV = {
  PATH: process.env.PATH || '/usr/local/bin:/usr/bin:/bin',
  HOME: process.env.HOME || '/tmp/shellm-sandbox',
  TMPDIR: process.env.TMPDIR || '/tmp',
  NO_COLOR: '1',
  // Node.js needs this for native modules / TLS
  NODE_EXTRA_CA_CERTS: process.env.NODE_EXTRA_CA_CERTS,
};

// Clean undefined values
for (const key of Object.keys(BASE_ENV)) {
  if (BASE_ENV[key] === undefined) delete BASE_ENV[key];
}

function buildSafeEnv(providerEnv) {
  return { ...BASE_ENV, ...providerEnv };
}

// Request files (a schema, images) live only in the request's own directory, readable by this
// user alone, and go with it.
function createWorkdir(files = {}) {
  const workdir = fs.mkdtempSync(path.join(os.tmpdir(), 'shellm-'));
  try {
    for (const [name, data] of Object.entries(files)) {
      fs.writeFileSync(path.join(workdir, name), data, { mode: 0o600 });
    }
  } catch (err) {
    fs.rmSync(workdir, { recursive: true, force: true });
    throw err;
  }
  return workdir;
}

const activeChildren = new Set();

function killActiveChildren(sig = 'SIGTERM') {
  for (const proc of activeChildren) {
    if (proc.pid) {
      try { process.kill(-proc.pid, sig); } catch { /* already exited */ }
    }
  }
}

function abortError(reason) {
  const message = reason instanceof Error ? reason.message : (typeof reason === 'string' ? reason : 'Request aborted');
  const err = new Error(message);
  err.name = 'AbortError';
  err.aborted = true;
  return err;
}

// Graceful termination of a detached process group: SIGTERM first, escalating to SIGKILL after 5s.
// When the child closes while the escalation timer is armed, sweep any remaining grandchildren immediately.
function createGroupKiller(proc) {
  let killTimer = null;

  function killGroup(sig) {
    if (!proc.pid) return;
    try { process.kill(-proc.pid, sig); } catch { /* already exited */ }
  }

  function terminate() {
    killGroup('SIGTERM');
    if (killTimer === null) {
      killTimer = setTimeout(() => {
        killTimer = null;
        killGroup('SIGKILL');
      }, 5000);
      killTimer.unref();
    }
  }

  function onClose() {
    if (killTimer !== null) {
      clearTimeout(killTimer);
      killTimer = null;
      killGroup('SIGKILL');
    }
  }

  function disarm() {
    if (killTimer !== null) {
      clearTimeout(killTimer);
      killTimer = null;
    }
  }

  return { terminate, onClose, disarm };
}

// A CLI started inside the SheLLM checkout loads its CLAUDE.md and settings and can read .env.
// Node emits 'close' after 'error' too, so a CLI that never started still loses its directory.
function spawnInWorkdir(command, args, env, { files, input } = {}) {
  const workdir = createWorkdir(files);
  let proc;
  try {
    proc = spawn(command, args, {
      stdio: [input === undefined ? 'ignore' : 'pipe', 'pipe', 'pipe'],
      cwd: workdir,
      env: buildSafeEnv(env),
      detached: true,
    });
  } catch (err) {
    fs.rmSync(workdir, { recursive: true, force: true });
    throw err;
  }
  activeChildren.add(proc);
  const untrack = () => activeChildren.delete(proc);
  proc.on('close', untrack);
  proc.on('error', untrack);
  // Decoding each pipe read on its own turned a multi-byte character split across two reads into
  // two U+FFFD; a streaming decoder holds the partial bytes until the rest arrives.
  proc.stdout.setEncoding('utf8');
  proc.stderr.setEncoding('utf8');
  proc.on('close', () => fs.rm(workdir, { recursive: true, force: true }, () => {}));
  if (input !== undefined) {
    // A CLI that exits before reading all of it closes the pipe; its exit code says why.
    proc.stdin.on('error', () => {});
    proc.stdin.end(input);
  }
  return proc;
}

/**
 * Execute a CLI command as a subprocess with timeout.
 * Stdin is ignored to prevent hanging on interactive prompts, unless `input` is given: then it
 * is written in full and closed.
 * Accepts an optional AbortSignal for client disconnect cleanup.
 */
function execute(command, args, { timeout = getTimeoutMs(), env, signal, files, input } = {}) {
  if (signal?.aborted) {
    return Promise.reject(abortError(signal.reason));
  }

  return new Promise((resolve, reject) => {
    let settled = false;
    let pendingError = null;
    const startTime = Date.now();
    let stdout = '';
    let stderr = '';
    let _stdoutTruncated = false;
    let _stderrTruncated = false;

    const proc = spawnInWorkdir(command, args, env, { files, input });
    const killer = createGroupKiller(proc);

    proc.stdout.on('data', (chunk) => {
      if (stdout.length < MAX_OUTPUT) {
        stdout += chunk;
      } else {
        _stdoutTruncated = true;
      }
    });

    proc.stderr.on('data', (chunk) => {
      if (stderr.length < MAX_OUTPUT) {
        stderr += chunk;
      } else {
        _stderrTruncated = true;
      }
    });

    const onAbort = () => {
      if (settled || pendingError) return;
      clearTimeout(timer);
      pendingError = abortError(signal.reason);
      // Wait for 'close' before rejecting so callers holding locks or queue slots
      // (e.g. Codex's OAuth mutex, ADR-0011) never release while the child is still alive.
      killer.terminate();
    };

    if (signal) {
      signal.addEventListener('abort', onAbort, { once: true });
    }

    const timer = setTimeout(() => {
      if (settled || pendingError) return;
      if (signal) signal.removeEventListener('abort', onAbort);
      pendingError = {
        code: null,
        stdout,
        stderr: `Process killed after ${timeout}ms`,
        duration_ms: Date.now() - startTime,
        timeout: true,
      };
      killer.terminate();
    }, timeout);

    proc.on('close', (code) => {
      clearTimeout(timer);
      if (signal) signal.removeEventListener('abort', onAbort);
      killer.onClose();
      if (settled) return;
      settled = true;
      if (pendingError) {
        if (pendingError.timeout) {
          pendingError.stdout = stdout;
          pendingError.duration_ms = Date.now() - startTime;
        }
        reject(pendingError);
        return;
      }
      const duration_ms = Date.now() - startTime;
      if (code === 0 && _stdoutTruncated) {
        reject({ code, stdout, stderr: `the CLI's output passed the ${MAX_OUTPUT / 1024 / 1024} MB cap and was cut, so it is not returned; ask for a shorter answer or stream it`, duration_ms, timeout: false, truncated: true });
      } else if (code === 0) {
        resolve({ stdout: stdout.trim(), stderr: stderr.trim(), duration_ms });
      } else {
        reject({ code, stdout, stderr: stderr.trim(), duration_ms, timeout: false });
      }
    });

    proc.on('error', (err) => {
      clearTimeout(timer);
      if (signal) signal.removeEventListener('abort', onAbort);
      killer.disarm();
      if (settled) return;
      settled = true;
      if (pendingError) {
        reject(pendingError);
        return;
      }
      reject({
        code: -1,
        stdout: '',
        stderr: err.message,
        duration_ms: Date.now() - startTime,
        timeout: false,
      });
    });
  });
}

/**
 * Execute a CLI command and yield stdout chunks as they arrive.
 * Accepts an AbortSignal for client disconnect cleanup.
 */
async function* executeStream(command, args, { timeout = getTimeoutMs(), env, signal, files, input } = {}) {
  // A client that left while queued aborts before the CLI exists, so the listener below never fires.
  if (signal?.aborted) return;
  const proc = spawnInWorkdir(command, args, env, { files, input });
  const killer = createGroupKiller(proc);

  let stderr = '';
  proc.stderr.on('data', (chunk) => {
    if (stderr.length < MAX_OUTPUT) stderr += chunk;
  });

  // Timeout safety net
  let timedOut = false;
  const timer = setTimeout(() => {
    timedOut = true;
    killer.terminate();
  }, timeout);

  // Kill subprocess group on abort (client disconnect) with SIGTERM -> SIGKILL escalation
  const onAbort = () => {
    clearTimeout(timer);
    killer.terminate();
  };
  if (signal) {
    signal.addEventListener('abort', onAbort, { once: true });
  }

  // Convert stdout events to an async iterable via a queue
  const chunks = [];
  let resolve = null;
  let done = false;
  let exitCode = null;
  let exitSignal = null;

  proc.stdout.on('data', (chunk) => {
    chunks.push(chunk);
    if (resolve) { resolve(); resolve = null; }
  });

  proc.on('close', (code, sig) => {
    clearTimeout(timer);
    if (signal) signal.removeEventListener('abort', onAbort);
    killer.onClose();
    exitCode = code;
    exitSignal = sig;
    done = true;
    if (resolve) { resolve(); resolve = null; }
  });

  proc.on('error', (err) => {
    clearTimeout(timer);
    if (signal) signal.removeEventListener('abort', onAbort);
    killer.disarm();
    stderr = err.message;
    exitCode = -1;
    done = true;
    if (resolve) { resolve(); resolve = null; }
  });

  // A consumer that stops reading (break, return) ends the generator here, not the CLI.
  try {
    while (true) {
      while (chunks.length > 0) {
        yield { type: 'chunk', data: chunks.shift() };
      }
      if (done) break;
      await new Promise((r) => { resolve = r; });
    }
  } finally {
    clearTimeout(timer);
    if (signal) signal.removeEventListener('abort', onAbort);
    if (!done) killer.terminate();
  }

  // Drain any remaining chunks
  while (chunks.length > 0) {
    yield { type: 'chunk', data: chunks.shift() };
  }

  // A process killed by a signal closes with a null code. Reading that as success ended a
  // timed-out stream with finish_reason "stop", cut mid-word and logged as a 200.
  if (timedOut) {
    throw { code: null, stderr: `Process killed after ${timeout}ms`, timeout: true };
  }
  if (exitCode !== 0 && !signal?.aborted) {
    const err = new Error(exitSignal ? `Process killed by ${exitSignal}` : `Process exited with code ${exitCode}`);
    err.code = exitCode;
    err.stderr = stderr.trim();
    throw err;
  }

  yield { type: 'done', stderr: stderr.trim() };
}

/**
 * Strip ANSI escape codes and control characters from CLI output.
 * Preserves newlines (\n) and tabs (\t) for readability.
 */
function stripNonPrintable(text) {
  if (typeof text !== 'string') return text;
  return text
    .replace(/\x1B\[[0-9;]*[A-Za-z]/g, '')         // ANSI escape sequences
    .replace(/\x1B\][^\x07]*\x07/g, '')             // OSC sequences
    .replace(/[\x00-\x08\x0B\x0C\x0E-\x1F]/g, ''); // control chars (keep \t=0x09, \n=0x0A, \r=0x0D)
}

module.exports = { execute, executeStream, buildSafeEnv, stripNonPrintable, activeChildren, killActiveChildren };
