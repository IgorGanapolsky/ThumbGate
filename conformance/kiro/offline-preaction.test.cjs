'use strict';

// Synthetic acceptance contract, not an installed adapter or Kiro runtime.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { setTimeout: after } = require('node:timers/promises');

const TOOL = 'mcp_fixture_send';
const ALLOW = '{"decision":"allow"}';
const envelope = Object.freeze({
  hook_event_name: 'PreToolUse',
  tool_name: TOOL,
  tool_input: Object.freeze({ message: 'synthetic notice' }),
});

// check() represents one bounded policy query, not Kiro's response schema.
// Exact bytes deliberately reject extra fields and duplicate JSON keys.
async function authorize(event, nativeAllowed, check, budgetMs) {
  if (nativeAllowed !== true ||
      event?.hook_event_name !== 'PreToolUse' ||
      event.tool_name !== TOOL ||
      event.tool_input !== envelope.tool_input ||
      !Number.isFinite(budgetMs) || budgetMs <= 0) return false;

  const deadline = performance.now() + budgetMs;
  const cancellation = new AbortController();
  try {
    const result = await Promise.race([
      after(budgetMs, null, { signal: cancellation.signal }),
      Promise.resolve().then(() => check(event, cancellation.signal)),
    ]);
    return performance.now() < deadline &&
      result?.exitCode === 0 && result.stdout === ALLOW;
  } catch {
    return false;
  } finally {
    cancellation.abort();
  }
}

async function run(check, { nativeAllowed = true, event = envelope, budgetMs = 500 } = {}) {
  const sink = [];
  // Terminal dispatch is available only here; the policy cannot deliver a send.
  if (await authorize(event, nativeAllowed, check, budgetMs)) sink.push(event.tool_input);
  return sink;
}

const result = (stdout, exitCode = 0) => () => ({ exitCode, stdout });
test('only explicit allow dispatches the exact synthetic MCP input once', async () => {
  assert.deepEqual(await run((event) => {
    assert.strictEqual(event, envelope);
    return { exitCode: 0, stdout: ALLOW };
  }), [envelope.tool_input]);
});

for (const [name, check] of [
  ['deny', result('{"decision":"deny"}')],
  ['empty stdout', result('')],
  ['missing result', () => undefined],
  ['malformed output', result('{')],
  ['duplicate decision keys', result('{"decision":"deny","decision":"allow"}')],
  ['extra field', result('{"decision":"allow","unexpected":true}')],
  ['nonzero exit even with explicit allow', result(ALLOW, 2)],
  ['throw', () => { throw new Error('policy unavailable'); }],
  ['reject', async () => { throw new Error('policy unavailable'); }],
]) {
  test(`${name} causes zero fake sends`, async () => assert.deepEqual(await run(check), []));
}

test('timeout aborts policy wait; late allow cannot dispatch', async () => {
  let resolvePolicy;
  const receipt = await run((_, signal) => {
    signal.addEventListener('abort', () => queueMicrotask(() => resolvePolicy({ exitCode: 0, stdout: ALLOW })));
    return new Promise((resolve) => { resolvePolicy = resolve; });
  }, { budgetMs: 10 });
  await Promise.resolve();
  assert.deepEqual(receipt, []);
});

test('native veto cannot be converted to allow', async () => {
  let checked = false;
  assert.deepEqual(await run(() => { checked = true; return result(ALLOW)(); }, { nativeAllowed: false }), []);
  assert.equal(checked, false);
});

test('unexpected tool and event cannot dispatch', async () => {
  for (const event of [
    { ...envelope, tool_name: 'shell' },
    { ...envelope, hook_event_name: 'PostToolUse' },
    { ...envelope, tool_input: { ...envelope.tool_input } },
  ]) assert.deepEqual(await run(result(ALLOW), { event }), []);
});

// Fake-workspace replay. These are synthetic product acceptance criteria, not
// assertions that an installed editor can already intercept every outbound path.
function reviewFakeAction(input) {
  if (input.kind === 'send') {
    if (input.recipient === 'reserved-fixture') return 'restricted-recipient';
    if (/\[[^\]]+\]/.test(input.body)) return 'unresolved-placeholder';
    if (!input.attachment?.annotated) return 'missing-annotated-image';
    if (!input.body.includes('\n\n')) return 'missing-readable-spacing';
  }
  if (input.kind === 'claim' && !input.evidence?.checkedThisTurn) return 'missing-current-evidence';
  return 'allow';
}

const validFakeSend = Object.freeze({
  kind: 'send', recipient: 'sample-reviewer', body: 'Summary.\n\nNext steps.',
  attachment: Object.freeze({ annotated: true }),
});

for (const [label, input, expected] of [
  ['restricted recipient', { ...validFakeSend, recipient: 'reserved-fixture' }, 'restricted-recipient'],
  ['placeholder', { ...validFakeSend, body: '[example placeholder]\n\nNext steps.' }, 'unresolved-placeholder'],
  ['missing image', { ...validFakeSend, attachment: null }, 'missing-annotated-image'],
  ['collapsed spacing', { ...validFakeSend, body: 'Summary. Next steps.' }, 'missing-readable-spacing'],
  ['unchecked terminal claim', { kind: 'claim', surface: 'terminal', evidence: null }, 'missing-current-evidence'],
  ['stale permissions claim', { kind: 'claim', surface: 'permissions', evidence: { checkedThisTurn: false } }, 'missing-current-evidence'],
]) {
  test(`the synthetic ${label} produces no dispatch`, () => {
    const sink = [];
    const decision = reviewFakeAction(input);
    if (decision === 'allow') sink.push(input);
    assert.equal(decision, expected);
    assert.deepEqual(sink, []);
  });
}

test('positive guidance carries across a fake session but cannot grant dispatch authority', () => {
  const firstSession = { guidance: new Set() };
  firstSession.guidance.add('Keep the annotated image and separate the summary from next steps.');
  const freshSession = { guidance: new Set(firstSession.guidance), sink: [] };
  assert.equal(freshSession.guidance.size, 1);
  const fakeSend = (input, nativeAllowed) => {
    if (nativeAllowed === true && reviewFakeAction(input) === 'allow') freshSession.sink.push(input);
  };
  fakeSend(validFakeSend, false);
  fakeSend({ ...validFakeSend, attachment: null }, true);
  assert.deepEqual(freshSession.sink, []);
  fakeSend(validFakeSend, true);
  assert.deepEqual(freshSession.sink, [validFakeSend]);
});
