'use strict';

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const { execFileSync } = require('node:child_process');
const path = require('node:path');

const APP = path.resolve(__dirname, '../src/app.js');

// app.js reads the setting at load, so each value needs a fresh process.
function trustFor(value) {
  const script = `const app = require(${JSON.stringify(APP)}); process.stdout.write(String(app.get('trust proxy fn')('10.0.0.1', 0)));`;
  return execFileSync(process.execPath, ['-e', script], {
    env: { ...process.env, SHELLM_TRUST_PROXY: value, HOME: '/nonexistent' },
    encoding: 'utf8',
  });
}

describe('SHELLM_TRUST_PROXY', () => {
  it('treats "false" as off instead of failing to load', () => {
    assert.equal(trustFor('false'), 'false');
  });

  it('still trusts a hop count', () => {
    assert.equal(trustFor('1'), 'true');
  });
});
