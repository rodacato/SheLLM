const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { setTimeout: sleep } = require('node:timers/promises');
const { execute, executeStream } = require('../../src/providers/base');

const REPO_ROOT = path.resolve(__dirname, '../..');
const PRINT_CWD = ['-e', 'process.stdout.write(process.cwd())'];

async function waitUntilGone(dir) {
  for (let i = 0; i < 50 && fs.existsSync(dir); i++) await sleep(10);
  return !fs.existsSync(dir);
}

describe('CLI working directory', () => {
  it('runs the CLI outside the SheLLM repository', async () => {
    const { stdout: workdir } = await execute('node', PRINT_CWD);
    assert.ok(path.isAbsolute(workdir));
    assert.ok(!workdir.startsWith(REPO_ROOT), `${workdir} is inside ${REPO_ROOT}`);
  });

  it('gives each request its own directory and removes it afterwards', async () => {
    const [a, b] = await Promise.all([execute('node', PRINT_CWD), execute('node', PRINT_CWD)]);
    assert.notStrictEqual(a.stdout, b.stdout);
    assert.ok(await waitUntilGone(a.stdout));
    assert.ok(await waitUntilGone(b.stdout));
  });

  it('removes the directory when the CLI fails', async () => {
    const script = 'process.stdout.write(process.cwd()); process.exit(3)';
    const err = await execute('node', ['-e', script]).catch((e) => e);
    assert.strictEqual(err.code, 3);
    assert.ok(await waitUntilGone(err.stdout));
  });

  it('removes the directory when spawn throws synchronously', async (t) => {
    const isolated = fs.mkdtempSync(path.join(os.tmpdir(), 'shellm-isolated-'));
    const tmpdirMock = t.mock.method(os, 'tmpdir', () => isolated);
    try {
      await assert.rejects(() => execute('node\0bad', []), /ERR_INVALID_ARG_VALUE|null byte/i);
      assert.ok(tmpdirMock.mock.callCount() >= 1, 'createWorkdir should use the isolated tmpdir');
      const leaked = fs.readdirSync(isolated);
      assert.deepStrictEqual(leaked, [], `temp workdir leaked after sync spawn throw: ${leaked.join(', ')}`);
    } finally {
      fs.rmSync(isolated, { recursive: true, force: true });
    }
  });

  it('clears the SIGKILL escalation timer when a timed-out process exits promptly on SIGTERM', async (t) => {
    const cleared = [];
    const scheduled = [];
    const origSetTimeout = global.setTimeout;
    const origClearTimeout = global.clearTimeout;
    t.mock.method(global, 'setTimeout', (fn, ms, ...args) => {
      const handle = origSetTimeout(fn, ms, ...args);
      if (ms === 5000) scheduled.push(handle);
      return handle;
    });
    t.mock.method(global, 'clearTimeout', (handle) => {
      cleared.push(handle);
      return origClearTimeout(handle);
    });

    await assert.rejects(
      () => execute('node', ['-e', 'setInterval(() => {}, 1000)'], { timeout: 100 }),
      (err) => err.timeout === true,
    );

    for (let i = 0; i < 50 && !scheduled.some((h) => cleared.includes(h)); i++) await sleep(10);
    assert.strictEqual(scheduled.length, 1, 'expected one 5s SIGKILL escalation timer');
    assert.ok(cleared.includes(scheduled[0]), 'SIGKILL escalation timer was not cleared after SIGTERM exit');
  });

  it('kills a stdio-closed grandchild that ignores SIGTERM immediately when timed-out parent closes', async () => {
    const parentScript = `
      const { spawn } = require('node:child_process');
      const child = spawn(process.execPath, ['-e', 'process.on("SIGTERM", () => {}); setInterval(() => {}, 1000)'], { stdio: 'ignore' });
      process.stdout.write(String(child.pid));
      setInterval(() => {}, 1000);
    `;
    const err = await execute('node', ['-e', parentScript], { timeout: 250 }).catch((e) => e);
    assert.strictEqual(err.timeout, true);
    const childPid = Number(err.stdout.trim());
    assert.ok(Number.isInteger(childPid) && childPid > 0, `expected grandchild pid, got ${JSON.stringify(err.stdout)}`);

    const alive = () => { try { process.kill(childPid, 0); return true; } catch { return false; } };
    for (let i = 0; i < 50 && alive(); i++) await sleep(10);
    const survived = alive();
    if (survived) process.kill(childPid, 'SIGKILL');
    assert.ok(!survived, `grandchild ${childPid} survived after timed-out parent closed`);
  });

  it('kills a stdio-closed grandchild that ignores SIGTERM immediately when timed-out stream closes', async () => {
    const parentScript = `
      const { spawn } = require('node:child_process');
      const child = spawn(process.execPath, ['-e', 'process.on("SIGTERM", () => {}); setInterval(() => {}, 1000)'], { stdio: 'ignore' });
      process.stdout.write(String(child.pid));
      setInterval(() => {}, 1000);
    `;
    let out = '';
    await assert.rejects(async () => {
      for await (const event of executeStream('node', ['-e', parentScript], { timeout: 250 })) {
        if (event.type === 'chunk') out += event.data;
      }
    }, (err) => err.timeout === true);

    const childPid = Number(out.trim());
    assert.ok(Number.isInteger(childPid) && childPid > 0, `expected grandchild pid, got ${JSON.stringify(out)}`);

    const alive = () => { try { process.kill(childPid, 0); return true; } catch { return false; } };
    for (let i = 0; i < 50 && alive(); i++) await sleep(10);
    const survived = alive();
    if (survived) process.kill(childPid, 'SIGKILL');
    assert.ok(!survived, `grandchild ${childPid} survived after timed-out stream closed`);
  });

  it('streams from outside the repository and cleans up', async () => {
    let workdir = '';
    for await (const event of executeStream('node', PRINT_CWD)) {
      if (event.type === 'chunk') workdir += event.data;
    }
    assert.ok(!workdir.startsWith(REPO_ROOT));
    assert.ok(await waitUntilGone(workdir));
  });

  describe('request files and stdin', () => {
    const READ_FILE = ['-e', `
      const fs = require('fs');
      const st = fs.statSync('req.bin');
      process.stdout.write(JSON.stringify({ cwd: process.cwd(), mode: st.mode & 0o777, bytes: fs.readFileSync('req.bin').length }));
    `];

    it('writes each file into the request directory, readable only by this user', async () => {
      const { stdout } = await execute('node', READ_FILE, { files: { 'req.bin': Buffer.alloc(1024, 7) } });
      const seen = JSON.parse(stdout);
      assert.equal(seen.mode, 0o600);
      assert.equal(seen.bytes, 1024);
      assert.ok(await waitUntilGone(seen.cwd));
    });

    it('removes the files when the CLI fails', async () => {
      const script = 'process.stdout.write(process.cwd()); process.exit(2)';
      const err = await execute('node', ['-e', script], { files: { 'req.bin': 'x' } }).catch((e) => e);
      assert.equal(err.code, 2);
      assert.ok(await waitUntilGone(err.stdout));
    });

    it('removes the files when a stream is cancelled mid-run', async () => {
      const ac = new AbortController();
      const script = 'process.stdout.write(process.cwd() + "\\n"); setInterval(() => {}, 1000)';
      let workdir = '';
      for await (const event of executeStream('node', ['-e', script], { files: { 'req.bin': 'x' }, signal: ac.signal })) {
        if (event.type !== 'chunk') continue;
        workdir += event.data;
        assert.ok(fs.existsSync(path.join(workdir.trim(), 'req.bin')));
        ac.abort();
      }
      assert.ok(await waitUntilGone(workdir.trim()));
    });

    it('writes the input to stdin and closes it', async () => {
      const echo = ['-e', 'let s = ""; process.stdin.on("data", (d) => { s += d; }).on("end", () => process.stdout.write(s))'];
      const { stdout } = await execute('node', echo, { input: '{"type":"user"}\n' });
      assert.equal(stdout, '{"type":"user"}');
    });

    it('keeps stdin closed when no input is given', async () => {
      const probe = ['-e', 'process.stdout.write(String(require("fs").fstatSync(0).isFIFO()))'];
      const { stdout } = await execute('node', probe);
      assert.equal(stdout, 'false');
    });
  });
});

describe('a stream that did not finish on its own', () => {
  const HANG = ['-e', 'process.stdout.write("partial"); setInterval(() => {}, 1000)'];

  it('fails with a timeout instead of ending as if it had finished', async () => {
    const seen = [];
    await assert.rejects(async () => {
      for await (const event of executeStream('node', HANG, { timeout: 300 })) seen.push(event.type);
    }, (err) => err.timeout === true && /killed after 300ms/.test(err.stderr));
    assert.ok(seen.includes('chunk'), 'what arrived before the kill still arrives');
    assert.ok(!seen.includes('done'), 'a killed stream must never report done');
  });

  it('fails when the process dies to a signal nobody sent on purpose', async () => {
    const script = ['-e', 'process.stdout.write("partial"); setTimeout(() => process.kill(process.pid, "SIGKILL"), 50)'];
    await assert.rejects(async () => {
      for await (const _event of executeStream('node', script)) { /* drain */ }
    }, /killed by SIGKILL/);
  });

  it('ends quietly when the caller aborted, since nobody is left to tell', async () => {
    const ac = new AbortController();
    for await (const event of executeStream('node', HANG, { signal: ac.signal })) {
      if (event.type === 'chunk') ac.abort();
    }
  });

  it('never starts the CLI when the caller aborted while it was queued', async () => {
    const marker = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'shellm-')), 'ran');
    const ac = new AbortController();
    ac.abort();
    for await (const _event of executeStream('node', ['-e', `require("fs").writeFileSync(${JSON.stringify(marker)}, "")`], { signal: ac.signal })) { /* drain */ }
    await sleep(200);
    assert.ok(!fs.existsSync(marker), 'the CLI ran for a caller that had already left');
  });

  it('stops the CLI when the caller stops reading', async () => {
    let pid = '';
    for await (const event of executeStream('node', ['-e', 'process.stdout.write(String(process.pid)); setInterval(() => {}, 1000)'])) {
      if (event.type !== 'chunk') continue;
      pid = event.data;
      break;
    }
    const alive = () => { try { process.kill(Number(pid), 0); return true; } catch { return false; } };
    for (let i = 0; i < 50 && alive(); i++) await sleep(10);
    const leaked = alive();
    if (leaked) process.kill(Number(pid), 'SIGKILL');
    assert.ok(!leaked, `CLI ${pid} kept running after the caller stopped reading`);
  });
});

describe('CLI output decoding', () => {
  // A pipe read can end mid-character; Spanish output is full of two-byte characters.
  const SPLIT = ['-e', 'const b = Buffer.from("diseño"); process.stdout.write(b.subarray(0, 5)); setTimeout(() => process.stdout.write(b.subarray(5)), 50);'];

  it('keeps a character split across two reads whole on a stream', async () => {
    let out = '';
    for await (const event of executeStream('node', SPLIT)) if (event.type === 'chunk') out += event.data;
    assert.equal(out, 'diseño');
  });

  it('keeps it whole on a buffered call too', async () => {
    assert.equal((await execute('node', SPLIT)).stdout, 'diseño');
  });
});
