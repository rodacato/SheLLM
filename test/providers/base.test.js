const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const { execute, executeStream, stripNonPrintable, activeChildren, killActiveChildren } = require('../../src/providers/base');

describe('base execute', () => {
  it('resolves with stdout/stderr/duration_ms on success', async () => {
    const result = await execute('echo', ['hello']);
    assert.strictEqual(result.stdout, 'hello');
    assert.strictEqual(typeof result.duration_ms, 'number');
  });

  it('rejects with code/stderr on non-zero exit', async () => {
    await assert.rejects(
      () => execute('node', ['-e', 'process.exit(1)']),
      (err) => {
        assert.strictEqual(err.code, 1);
        assert.strictEqual(err.timeout, false);
        assert.strictEqual(typeof err.duration_ms, 'number');
        return true;
      }
    );
  });

  it('rejects with code=-1 on spawn error (command not found)', async () => {
    await assert.rejects(
      () => execute('nonexistent_command_xyz_123', []),
      (err) => {
        assert.strictEqual(err.code, -1);
        assert.match(err.stderr, /ENOENT/);
        return true;
      }
    );
  });

  it('rejects with timeout=true when process exceeds timeout', async () => {
    await assert.rejects(
      () => execute('sleep', ['10'], { timeout: 200 }),
      (err) => {
        assert.strictEqual(err.timeout, true);
        assert.strictEqual(err.code, null);
        assert.match(err.stderr, /killed after/);
        return true;
      }
    );
  });

  // Past the cap the answer is cut mid-way, and a cut JSON answer used to reach the caller as content.
  it('fails rather than return stdout cut at the 1MB cap', async () => {
    await assert.rejects(
      () => execute('node', ['-e', 'process.stdout.write("x".repeat(1.5 * 1024 * 1024))'], { timeout: 10000 }),
      (err) => err.truncated === true && /1 MB/.test(err.stderr) && err.stdout.length <= 1.5 * 1024 * 1024,
    );
  });

  it('passes environment variables to subprocess', async () => {
    const result = await execute('node', [
      '-e',
      'process.stdout.write(process.env.TEST_VAR || "")',
    ], { env: { TEST_VAR: 'hello123' } });
    assert.strictEqual(result.stdout, 'hello123');
  });

  it('sets NO_COLOR=1 in subprocess environment', async () => {
    const result = await execute('node', [
      '-e',
      'process.stdout.write(process.env.NO_COLOR || "")',
    ]);
    assert.strictEqual(result.stdout, '1');
  });

  it('rejects immediately with AbortError when signal is already aborted', async () => {
    const ac = new AbortController();
    ac.abort('already gone');
    await assert.rejects(
      () => execute('sleep', ['10'], { signal: ac.signal }),
      (err) => err.name === 'AbortError' && err.aborted === true,
    );
    assert.strictEqual(activeChildren.size, 0);
  });

  it('aborts a running subprocess on signal and cleans up activeChildren', async () => {
    const ac = new AbortController();
    const run = execute('sleep', ['30'], { timeout: 10000, signal: ac.signal });
    assert.strictEqual(activeChildren.size, 1);

    ac.abort();
    await assert.rejects(() => run, (err) => err.name === 'AbortError');
    assert.strictEqual(activeChildren.size, 0);
  });

  it('holds execute() pending on abort until the dying child actually exits', async () => {
    const ac = new AbortController();
    // Trap SIGTERM and delay exit by 150ms to verify execute() does not settle before close.
    const script = 'process.on("SIGTERM", () => setTimeout(() => process.exit(0), 150)); setInterval(() => {}, 1000);';
    let settled = false;
    const run = execute('node', ['-e', script], { timeout: 10000, signal: ac.signal })
      .catch((err) => { settled = true; throw err; });

    // Give node enough time to install its SIGTERM handler before aborting.
    await new Promise((r) => setTimeout(r, 80));
    const abortedAt = Date.now();
    ac.abort();

    await new Promise((r) => setTimeout(r, 50));
    assert.strictEqual(settled, false, 'execute() must stay pending while the child is still alive');

    await assert.rejects(() => run, (err) => err.name === 'AbortError');
    assert.ok(Date.now() - abortedAt >= 100, 'execute() rejected before the child finished its SIGTERM delay');
    assert.strictEqual(activeChildren.size, 0);
  });

  it('killActiveChildren terminates lingering detached children', async () => {
    const run = execute('sleep', ['30'], { timeout: 10000 });
    assert.strictEqual(activeChildren.size, 1);

    killActiveChildren('SIGTERM');
    await assert.rejects(() => run);
    assert.strictEqual(activeChildren.size, 0);
  });

  it('executeStream cleans up subprocess on early iterator exit', async () => {
    const gen = executeStream('node', [
      '-e',
      'setInterval(() => process.stdout.write("tick\\n"), 20)',
    ], { timeout: 10000 });

    const first = await gen.next();
    assert.strictEqual(first.value.type, 'chunk');
    assert.strictEqual(activeChildren.size, 1);

    await gen.return();
    for (let i = 0; i < 50 && activeChildren.size > 0; i++) {
      await new Promise((r) => setTimeout(r, 20));
    }
    assert.strictEqual(activeChildren.size, 0);
  });
});

describe('stripNonPrintable', () => {
  it('strips ANSI color codes', () => {
    assert.strictEqual(stripNonPrintable('\x1B[31mred\x1B[0m'), 'red');
    assert.strictEqual(stripNonPrintable('\x1B[1;32mbold green\x1B[0m'), 'bold green');
  });

  it('preserves newlines and tabs', () => {
    assert.strictEqual(stripNonPrintable('line1\nline2\ttab'), 'line1\nline2\ttab');
  });

  it('strips null bytes and control chars', () => {
    assert.strictEqual(stripNonPrintable('he\x00llo\x01'), 'hello');
    assert.strictEqual(stripNonPrintable('abc\x07def'), 'abcdef');
  });

  it('handles non-string input', () => {
    assert.strictEqual(stripNonPrintable(null), null);
    assert.strictEqual(stripNonPrintable(123), 123);
  });

  it('handles empty string', () => {
    assert.strictEqual(stripNonPrintable(''), '');
  });
});
