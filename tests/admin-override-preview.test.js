'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const vm = require('node:vm');
const { page } = require('../scripts/admin-override');

const sample = {
  id: 'safe-example', tool: 'Shell', shown: 'printf "[masked]" <example>',
  gate: 'demo-policy', at: '2026-12-17T20:00:00Z', overridable: true,
};

async function previewHarness(blocks) {
  const elements = new Map();
  const events = {};
  const posts = [];
  function get(id) {
    if (!elements.has(id)) elements.set(id, {
      value: '', hidden: true, addEventListener(name, fn) { this[name] = fn; },
      focus() {}, scrollIntoView() {},
    });
    return elements.get(id);
  }
  const state = { holds: [], recentBlocks: blocks || [
    sample, { ...sample, gate: 'old-policy' }, { ...sample, id: 'missing', shown: '' },
    { ...sample, id: 'hard-example', gate: 'secret-exfiltration', overridable: false },
    { ...sample, id: 'self-protect', gate: 'self-protect-config', overridable: false },
    { ...sample, id: 'hard-example' },
  ], rules: [], learned: [], allowOnce: [] };
  const script = page.renderOverridePage({ session: true }).match(/<script>([^]*?)<\/script>/)[1];
  vm.runInNewContext(script, {
    URLSearchParams, location: { search: '?project=all' },
    document: { getElementById: get, querySelectorAll: () => [], addEventListener: (name, listener) => { events[name] = listener; } },
    fetch: async (url, opts) => {
      if (opts.method === 'POST') posts.push(JSON.parse(opts.body));
      return { ok: true, json: async () => opts.method === 'POST' ? { message: 'Recorded' } : state };
    },
  });
  await new Promise(setImmediate);
  function click(action, id) {
    return events.click({ target: { closest: (selector) =>
      selector === 'button[data-action]' ? { dataset: { action, id }, focus() {} } : null } });
  }
  return { get, click, posts };
}

test('review shows the selected masked command, tool, gate and time without changing anything', async () => {
  const { get, click, posts } = await previewHarness();
  assert.match(get('blocks').innerHTML, /Review allow-once/);
  assert.doesNotMatch(get('blocks').innerHTML, /data-id="(?:hard-example|missing)"/);
  assert.equal(get('blocks').innerHTML.match(/data-id="safe-example"/g).length, 1);
  get('confirm').value = 'APPROVE';
  click('review-once', sample.id);
  assert.equal(get('onceReview').hidden, false);
  assert.equal(get('onceCommand').textContent, sample.shown);
  assert.match(get('onceContext').textContent, /Shell.*demo-policy.*2026-12-17T20:00:00/);
  assert.equal(posts.length, 0);
});

test('only a selected eligible row and a fresh confirmation submit the unchanged allow-once action', async () => {
  const { get, click, posts } = await previewHarness();
  get('confirm').value = 'APPROVE';
  click('allow-once', sample.id);
  click('review-once', 'hard-example');
  click('review-once', sample.id);
  click('allow-once');
  assert.equal(posts.length, 0);
  get('onceConfirm').value = 'APPROVE';
  click('cancel-once');
  click('allow-once');
  assert.equal(posts.length, 0);
  click('review-once', sample.id);
  assert.equal(get('onceConfirm').value, '');
  get('onceConfirm').value = 'APPROVE';
  click('allow-once', 'hard-example');
  assert.deepEqual(posts, [{ action: 'allow-once', id: sample.id, confirm: 'APPROVE' }]);
  click('allow-once');
  assert.equal(posts.length, 1);
  await new Promise(setImmediate);
});

test('hard-block explanations are visible without arming and never offer an allowance', async () => {
  const { get, posts } = await previewHarness();
  assert.match(get('blocks').innerHTML, /matched a rule that protects secrets/);
  assert.match(get('blocks').innerHTML, /protects ThumbGate settings/);
  assert.doesNotMatch(get('blocks').innerHTML, /data-id="(?:hard-example|self-protect)"/);
  assert.equal(posts.length, 0);
});

test('no eligible command is reported separately from an empty hold list', async () => {
  const { get } = await previewHarness([{ ...sample, overridable: false }]);
  assert.match(get('holds').innerHTML, /No holds/);
  assert.match(get('blocks').innerHTML, /No recent command is eligible/);
});
