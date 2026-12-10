const { describe, it } = require('node:test');
const assert = require('node:assert/strict');

const codex = require('../../src/providers/codex');

const configValue = (args, key) => args.find((arg, i) => args[i - 1] === '-c' && arg.startsWith(`${key}=`));

describe('reasoning effort reaches each CLI in its own terms', () => {
  it('hands codex the level it was given', () => {
    for (const effort of ['low', 'medium', 'high', 'xhigh']) {
      const args = codex.buildArgs({ prompt: 'ping', model: 'codex', effort });
      assert.equal(configValue(args, 'model_reasoning_effort'), `model_reasoning_effort="${effort}"`);
      assert.equal(args.at(-1), '-', 'the stdin marker stays last');
    }
  });

  it('takes claude\'s max as its own ceiling, so a fallback from claude still runs', () => {
    const args = codex.buildArgs({ prompt: 'ping', model: 'codex', effort: 'max' });
    assert.equal(configValue(args, 'model_reasoning_effort'), 'model_reasoning_effort="xhigh"');
  });

  it('leaves codex on its own configuration when the request names no level', () => {
    const args = codex.buildArgs({ prompt: 'ping', model: 'codex' });
    assert.equal(configValue(args, 'model_reasoning_effort'), undefined);
  });

  it('rejects unsupported reasoning effort levels with 400 invalid_request before spawning', async () => {
    for (const effort of ['minimal', 'extreme', 'high"\nfeatures.memories=true']) {
      assert.throws(
        () => codex.buildArgs({ prompt: 'ping', model: 'codex', effort }),
        (err) => err.status === 400 && err.code === 'invalid_request' && /reasoning effort/i.test(err.message),
      );
      await assert.rejects(
        () => codex.chat({ prompt: 'ping', model: 'codex', effort }),
        (err) => err.status === 400 && err.code === 'invalid_request',
      );
      await assert.rejects(async () => {
        for await (const _e of codex.chatStream({ prompt: 'ping', model: 'codex', effort })) { /* drain */ }
      }, (err) => err.status === 400 && err.code === 'invalid_request');
    }
  });
});
