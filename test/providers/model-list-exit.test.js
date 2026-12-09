const { describe, it, before, after } = require('node:test');
const assert = require('node:assert/strict');
const { spawnSync } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { setTimeout: sleep } = require('node:timers/promises');

const REPO_ROOT = path.resolve(__dirname, '../..');

async function waitUntilGone(dir) {
  for (let i = 0; i < 50 && fs.existsSync(dir); i++) await sleep(10);
  return !fs.existsSync(dir);
}

// codex app-server can exit without answering (logged out, a bad config). The catalog read must
// end with the process, not 25 s later, and writing to the dead process must not crash SheLLM.
describe('codex app-server that exits without answering', () => {
  const originalPath = process.env.PATH;
  let fakeBin;
  let modeFile;
  let infoFile;
  let appServerCall;

  before(() => {
    assert.ok(!require.cache[require.resolve('../../src/providers/base')], 'base.js already captured the real PATH');
    fakeBin = fs.mkdtempSync(path.join(os.tmpdir(), 'shellm-fakebin-'));
    modeFile = path.join(fakeBin, 'mode');
    infoFile = path.join(fakeBin, 'info.json');
    const codexBin = path.join(fakeBin, 'codex');
    fs.writeFileSync(codexBin, `#!${process.execPath}
const fs = require('fs');
const mode = fs.readFileSync(${JSON.stringify(modeFile)}, 'utf8');
if (mode === 'exit') process.exit(1);
if (mode === 'flood') {
  process.stdout.write('x'.repeat(1.5 * 1024 * 1024));
  setInterval(() => {}, 1000);
  return;
}
if (mode === 'split-utf8') {
  process.stdin.on('data', (chunk) => {
    for (const line of String(chunk).split('\\n').filter(Boolean)) {
      const { id } = JSON.parse(line);
      if (id === 1) {
        const buf = Buffer.from(JSON.stringify({ jsonrpc: '2.0', id, result: { data: ['diseño'] } }) + '\\n');
        const split = buf.indexOf(Buffer.from('ñ')) + 1;
        process.stdout.write(buf.subarray(0, split));
        setTimeout(() => process.stdout.write(buf.subarray(split)), 20);
      }
    }
  });
  return;
}
let childPid = null;
if (mode === 'grandchild') {
  const { spawn } = require('child_process');
  const child = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { stdio: 'ignore' });
  childPid = child.pid;
}
fs.writeFileSync(${JSON.stringify(infoFile)}, JSON.stringify({ cwd: process.cwd(), childPid }));
process.stdin.on('data', (chunk) => {
  for (const line of String(chunk).split('\\n').filter(Boolean)) {
    const { id } = JSON.parse(line);
    process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id, result: { data: ['ok'] } }) + '\\n');
  }
});
`, { mode: 0o755 });
    // First execution of a newly written executable on macOS pays a one-time Gatekeeper/syspolicyd
    // scan (300-1800 ms under parallel test load); warm it here so the timing test measures
    // appServerCall's exit handling rather than OS first-exec latency.
    fs.writeFileSync(modeFile, 'exit');
    spawnSync(codexBin, [], { stdio: 'ignore' });
    process.env.PATH = `${fakeBin}${path.delimiter}${originalPath}`;
    ({ appServerCall } = require('../../src/providers/model-list'));
  });

  after(() => {
    process.env.PATH = originalPath;
    fs.rmSync(fakeBin, { recursive: true, force: true });
  });

  it('answers null as soon as the process is gone', async () => {
    fs.writeFileSync(modeFile, 'exit');
    const started = Date.now();

    const result = await appServerCall('model/list');

    assert.equal(result, null);
    assert.ok(Date.now() - started < 1500, `took ${Date.now() - started} ms`);
  });

  it('still reads the answer from a server that stays up and cleans up its temp workdir', async () => {
    fs.writeFileSync(modeFile, 'serve');

    assert.deepEqual(await appServerCall('model/list'), { data: ['ok'] });
    const info = JSON.parse(fs.readFileSync(infoFile, 'utf8'));
    assert.ok(!info.cwd.startsWith(REPO_ROOT), `spawned inside repo: ${info.cwd}`);
    assert.ok(await waitUntilGone(info.cwd), `temp workdir leaked: ${info.cwd}`);
  });

  it('kills the entire process group including grandchildren', async () => {
    fs.writeFileSync(modeFile, 'grandchild');

    assert.deepEqual(await appServerCall('model/list'), { data: ['ok'] });
    const { childPid } = JSON.parse(fs.readFileSync(infoFile, 'utf8'));
    assert.ok(childPid > 0);
    const alive = () => { try { process.kill(childPid, 0); return true; } catch { return false; } };
    for (let i = 0; i < 50 && alive(); i++) await sleep(10);
    const leaked = alive();
    if (leaked) process.kill(childPid, 'SIGKILL');
    assert.ok(!leaked, `grandchild ${childPid} survived appServerCall shutdown`);
  });

  it('caps stdout buffer size and aborts runaway output', async () => {
    fs.writeFileSync(modeFile, 'flood');

    const result = await appServerCall('model/list', { timeout: 5000 });
    assert.equal(result, null);
  });

  it('decodes multi-byte UTF-8 characters split across chunks', async () => {
    fs.writeFileSync(modeFile, 'split-utf8');

    assert.deepEqual(await appServerCall('model/list'), { data: ['diseño'] });
  });
});
