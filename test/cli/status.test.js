const { describe, it, before, after } = require('node:test');
const assert = require('node:assert/strict');
const { once } = require('node:events');
const { execFile } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const CLI = path.resolve(__dirname, '../../src/cli.js');

function status(port, home) {
  return new Promise((resolve) => {
    execFile(process.execPath, [CLI, 'status'], { env: { PATH: process.env.PATH, HOME: home, PORT: String(port) }, timeout: 10000 },
      (err, stdout, stderr) => resolve({ status: err ? err.code : 0, stdout, stderr }));
  });
}

describe('shellm status', () => {
  let home;
  let server;

  before(async () => {
    home = fs.mkdtempSync(path.join(os.tmpdir(), 'shellm-home-'));
    require('../../src/db').initDb(':memory:');
    server = require('../../src/server').startServer({ port: 0 });
    await once(server, 'listening');
  });

  after(() => {
    server.close();
    require('../../src/db').closeDb();
    fs.rmSync(home, { recursive: true, force: true });
  });

  it('reports a running server and exits 0', async () => {
    const result = await status(server.address().port, home);
    assert.strictEqual(result.status, 0, result.stdout + result.stderr);
    assert.match(result.stdout, /SheLLM is running on http:\/\/127\.0\.0\.1:\d+/);
  });

  it('exits non-zero when nothing answers on the port', async () => {
    const probe = require('node:net').createServer().listen(0, '127.0.0.1');
    await once(probe, 'listening');
    const freePort = probe.address().port;
    probe.close();

    const result = await status(freePort, home);
    assert.strictEqual(result.status, 1);
    assert.match(result.stdout, /not responding/);
  });

  it('uses https:// in baseUrl only when both TLS cert and key are configured', () => {
    const { baseUrl } = require('../../src/cli/status');
    const prevCert = process.env.SHELLM_TLS_CERT;
    const prevKey = process.env.SHELLM_TLS_KEY;
    try {
      delete process.env.SHELLM_TLS_CERT;
      delete process.env.SHELLM_TLS_KEY;
      assert.match(baseUrl(), /^http:\/\//);

      process.env.SHELLM_TLS_CERT = '/tmp/cert.pem';
      assert.match(baseUrl(), /^http:\/\//, 'cert without key stays http');

      process.env.SHELLM_TLS_KEY = '/tmp/key.pem';
      assert.match(baseUrl(), /^https:\/\//, 'both cert and key switches to https');
    } finally {
      if (prevCert === undefined) delete process.env.SHELLM_TLS_CERT;
      else process.env.SHELLM_TLS_CERT = prevCert;
      if (prevKey === undefined) delete process.env.SHELLM_TLS_KEY;
      else process.env.SHELLM_TLS_KEY = prevKey;
    }
  });

  it('normalizes wildcard bind hosts 0.0.0.0 and :: to loopback in connectUrl while preserving baseUrl', () => {
    const { baseUrl, connectUrl } = require('../../src/cli/status');
    const prevHost = process.env.HOST;
    const prevCert = process.env.SHELLM_TLS_CERT;
    const prevKey = process.env.SHELLM_TLS_KEY;
    try {
      delete process.env.SHELLM_TLS_CERT;
      delete process.env.SHELLM_TLS_KEY;

      process.env.HOST = '0.0.0.0';
      assert.match(baseUrl(), /^http:\/\/0\.0\.0\.0:\d+$/);
      assert.match(connectUrl(), /^http:\/\/127\.0\.0\.1:\d+$/);

      process.env.HOST = '::';
      assert.match(baseUrl(), /^http:\/\/\[::\]:\d+$/);
      assert.match(connectUrl(), /^http:\/\/\[::1\]:\d+$/);

      process.env.SHELLM_TLS_CERT = '/tmp/cert.pem';
      process.env.SHELLM_TLS_KEY = '/tmp/key.pem';

      process.env.HOST = '0.0.0.0';
      assert.match(baseUrl(), /^https:\/\/0\.0\.0\.0:\d+$/);
      assert.match(connectUrl(), /^https:\/\/127\.0\.0\.1:\d+$/);

      process.env.HOST = '::';
      assert.match(baseUrl(), /^https:\/\/\[::\]:\d+$/);
      assert.match(connectUrl(), /^https:\/\/\[::1\]:\d+$/);
    } finally {
      if (prevHost === undefined) delete process.env.HOST;
      else process.env.HOST = prevHost;
      if (prevCert === undefined) delete process.env.SHELLM_TLS_CERT;
      else process.env.SHELLM_TLS_CERT = prevCert;
      if (prevKey === undefined) delete process.env.SHELLM_TLS_KEY;
      else process.env.SHELLM_TLS_KEY = prevKey;
    }
  });
});
