'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const nem = require('../scripts/nemotron-infer');

test('provider order: custom endpoint, then NVIDIA, then OpenRouter, then none', () => {
  assert.equal(nem.resolveNemotron({ THUMBGATE_NEMOTRON_BASE_URL: 'http://x/v1/', THUMBGATE_NEMOTRON_MODEL: 'm', NVIDIA_API_KEY: 'k' }).name, 'custom');
  const nv = nem.resolveNemotron({ NVIDIA_API_KEY: 'k', OPENROUTER_API_KEY: 'o' });
  assert.deepEqual({ n: nv.name, b: nv.baseUrl, m: nv.model }, { n: 'nvidia', b: nem.NVIDIA_BASE_URL, m: nem.NVIDIA_MODEL });
  const or = nem.resolveNemotron({ OPENROUTER_API_KEY: 'o' });
  assert.deepEqual({ n: or.name, b: or.baseUrl, m: or.model }, { n: 'openrouter', b: nem.OPENROUTER_BASE_URL, m: nem.OPENROUTER_MODEL });
  assert.equal(nem.resolveNemotron({}).name, 'none');
});

test('dry run sends nothing and a missing provider fails clearly', async () => {
  let calls = 0;
  const fetchImpl = async () => { calls += 1; return { ok: true, text: async () => '{}' }; };
  const plan = await nem.askNemotron({ prompt: 'hi', env: { OPENROUTER_API_KEY: 'o' }, fetchImpl });
  assert.equal(plan.sent, false);
  assert.equal(calls, 0);
  await assert.rejects(nem.askNemotron({ prompt: 'hi', env: {}, fetchImpl }), /No provider/);
  await assert.rejects(nem.askNemotron({ prompt: '  ', env: { OPENROUTER_API_KEY: 'o' }, fetchImpl }), /No prompt/);
});

test('--send posts a redacted prompt with the bearer key and returns the reply', async () => {
  let seen;
  const fetchImpl = async (url, init) => {
    seen = { url, init };
    return { ok: true, status: 200, text: async () => JSON.stringify({ choices: [{ message: { content: 'pong' } }] }) };
  };
  assert.doesNotMatch(nem.redactPrompt('mail alice@example.com ssn 123-45-6789'), /alice@example\.com|123-45-6789/);
  const out = await nem.askNemotron({ prompt: 'ping nvapi-ABCDEFGHIJKLMNOPQRSTUV', send: true, env: { NVIDIA_API_KEY: 'nvapi-test-key' }, fetchImpl });
  assert.equal(out.reply, 'pong');
  assert.equal(seen.url, `${nem.NVIDIA_BASE_URL}/chat/completions`);
  assert.equal(seen.init.headers.Authorization, 'Bearer nvapi-test-key');
  assert.doesNotMatch(seen.init.body, /ABCDEFGHIJKLMNOPQRSTUV/);
  const sent = JSON.parse(seen.init.body).messages[0].content;
  assert.match(sent, /^ping /);
  assert.equal(nem.redactPrompt('plain question about sorting'), 'plain question about sorting');
});

test('--send=false stays a dry run and bad flag operands are rejected', async () => {
  assert.equal(nem.parseNemotronArgs(['--send=false', 'hi']).args.send, false);
  assert.equal(nem.parseNemotronArgs(['--send=true', 'hi']).args.send, true);
  assert.throws(() => nem.parseNemotronArgs(['hi', '--send', '--model']), /--model needs a value/);
  assert.throws(() => nem.parseNemotronArgs(['hi', '--model', '--send']), /--model needs a value/);
  const fetchImpl = async () => ({ ok: true, status: 200, text: async () => '{}' });
  for (const bad of ['-1', 'abc', 'Infinity', '1.5']) {
    await assert.rejects(nem.askNemotron({ prompt: 'x', send: true, args: { 'max-tokens': bad }, env: { NVIDIA_API_KEY: 'k' }, fetchImpl }), /positive whole number/);
  }
});

test('flags before the prompt keep the prompt, and value flags consume their value', () => {
  assert.deepEqual(nem.parseNemotronArgs(['--json', 'Explain a binary search']), { args: { json: true }, prompt: 'Explain a binary search' });
  assert.deepEqual(nem.parseNemotronArgs(['--send', 'hi', 'there', '--model', 'm1']), { args: { send: true, model: 'm1' }, prompt: 'hi there' });
  assert.deepEqual(nem.parseNemotronArgs(['--model=m2', 'x']), { args: { model: 'm2' }, prompt: 'x' });
});

test('an HTTP error surfaces the provider and status', async () => {
  const fetchImpl = async () => ({ ok: false, status: 401, text: async () => 'bad key' });
  await assert.rejects(nem.askNemotron({ prompt: 'x', send: true, env: { NVIDIA_API_KEY: 'k' }, fetchImpl }), /nvidia returned HTTP 401/);
  const echo = async () => ({ ok: false, status: 401, text: async () => 'Invalid API key: nvapi-ABCDEFGHIJKLMNOPQRSTUV' });
  await assert.rejects(nem.askNemotron({ prompt: 'x', send: true, env: { NVIDIA_API_KEY: 'k' }, fetchImpl: echo }), (err) => !/ABCDEFGHIJKLMNOPQRSTUV/.test(err.message));
});

test('AI_GATEWAY_API_KEY selects Vercel AI Gateway with $0 Nemotron default or custom virtual model', () => {
  const gw = nem.resolveNemotron({ AI_GATEWAY_API_KEY: 'vck_test', NVIDIA_API_KEY: 'n' });
  assert.deepEqual({ n: gw.name, b: gw.baseUrl, m: gw.model }, {
    n: 'vercel-ai-gateway',
    b: 'https://ai-gateway.vercel.sh/v1',
    m: 'nvidia/nemotron-3.5-lightning-free',
  });
  const vmc = nem.resolveNemotron({ AI_GATEWAY_API_KEY: 'vck_test', THUMBGATE_AI_GATEWAY_MODEL: 'vmc/thumbgate-ops' });
  assert.equal(vmc.model, 'vmc/thumbgate-ops');
});
