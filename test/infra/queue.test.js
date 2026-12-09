'use strict';

const { describe, it, beforeEach, afterEach } = require('node:test');
const assert = require('node:assert/strict');

const { RequestQueue } = require('../../src/infra/queue');

function deferred() {
  let resolve;
  const promise = new Promise((r) => { resolve = r; });
  return { promise, resolve };
}

describe('RequestQueue microtask handoff', () => {
  const previous = {};

  beforeEach(() => {
    for (const key of ['MAX_CONCURRENT', 'MAX_QUEUE_DEPTH']) previous[key] = process.env[key];
    process.env.MAX_CONCURRENT = '1';
    process.env.MAX_QUEUE_DEPTH = '10';
  });

  afterEach(() => {
    for (const [key, value] of Object.entries(previous)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  });

  it('preserves FIFO order and never exceeds MAX_CONCURRENT when a newcomer arrives during release', async () => {
    const queue = new RequestQueue();
    const firstGate = deferred();
    const secondGate = deferred();
    const order = [];
    let maxActive = 0;

    const record = (name) => {
      maxActive = Math.max(maxActive, queue.active);
      order.push(name);
    };

    const first = queue.enqueue(async () => {
      record('first');
      await firstGate.promise;
    }, { request_id: 'first' });

    const second = queue.enqueue(async () => {
      record('second');
      await secondGate.promise;
    }, { request_id: 'second' });

    // Registered on firstGate.promise BEFORE resolve() so this microtask runs right after
    // first's finally block shifts `second`, before `second`'s await continuation runs.
    let third;
    let activeDuringHandoff;
    const raceObserver = firstGate.promise.then(() => {
      activeDuringHandoff = queue.active;
      third = queue.enqueue(async () => {
        record('third');
      }, { request_id: 'third' });
    });

    firstGate.resolve();
    await raceObserver;
    assert.strictEqual(activeDuringHandoff, 1, 'released slot must remain reserved synchronously for the queued job');
    assert.strictEqual(queue.active, 1, 'newcomer must not exceed MAX_CONCURRENT');
    assert.strictEqual(queue.pending.length, 1, 'newcomer must wait behind the dequeued job');

    secondGate.resolve();
    await Promise.all([first, second, third]);

    assert.deepStrictEqual(order, ['first', 'second', 'third']);
    assert.strictEqual(maxActive, 1);
    assert.strictEqual(queue.active, 0);
  });

  it('maintains FIFO and <= MAX_CONCURRENT under burst release and simultaneous arrival', async () => {
    process.env.MAX_CONCURRENT = '2';
    const queue = new RequestQueue();
    const gates = [deferred(), deferred()];
    const order = [];
    let maxActive = 0;

    const run = (label, gate) => queue.enqueue(async () => {
      maxActive = Math.max(maxActive, queue.active);
      order.push(label);
      if (gate) await gate.promise;
    }, { request_id: label });

    const a = run('a', gates[0]);
    const b = run('b', gates[1]);
    const cGate = deferred();
    const dGate = deferred();
    const c = run('c', cGate);
    const d = run('d', dGate);

    const newcomers = [];
    const raceA = gates[0].promise.then(() => { newcomers.push(run('e')); });
    const raceB = gates[1].promise.then(() => { newcomers.push(run('f')); });

    gates[0].resolve();
    gates[1].resolve();
    await Promise.all([raceA, raceB]);

    assert.ok(queue.active <= 2, `expected active <= 2, got ${queue.active}`);
    assert.strictEqual(queue.pending.length, 2, 'both newcomers must queue behind c and d');

    cGate.resolve();
    dGate.resolve();
    await Promise.all([a, b, c, d, ...newcomers]);

    assert.deepStrictEqual(order, ['a', 'b', 'c', 'd', 'e', 'f']);
    assert.ok(maxActive <= 2, `expected maxActive <= 2, got ${maxActive}`);
    assert.strictEqual(queue.active, 0);
  });
});
