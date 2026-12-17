'use strict';

// `thumbgate rule-audit` sends the learned rules to a long-context model and prints conflicts, dead rules and overlaps.
// These tests pin the safety properties: dry run by default, redaction before send, report-only, and findings that
// name rule ids not in the input are dropped.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFileSync } = require('node:child_process');

const audit = require('../scripts/long-context-rule-audit');

const CLI = path.join(__dirname, '..', 'bin', 'cli.js');
// Built at runtime so the repo's secret scanners don't flag a fixture as a real token.
const FAKE_TOKEN = ['gh', 'p_', 'abcdefghijklmnopqrstuvwxyz0123456789'].join('');

function fixture() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'tg-rule-audit-'));
  const feedbackDir = path.join(root, 'fb');
  const cwd = path.join(root, 'repo');
  fs.mkdirSync(feedbackDir, { recursive: true });
  fs.mkdirSync(cwd, { recursive: true });
  fs.writeFileSync(path.join(feedbackDir, 'auto-promoted-gates.json'), JSON.stringify({
    version: 1,
    gates: [
      { id: 'ask-before-publish', active: true, action: 'warn', pattern: 'npm\\s+publish', message: 'Ask before publishing' },
      { id: 'publish-dup', active: true, action: 'warn', pattern: 'npm publish', message: `Ask first. token ${FAKE_TOKEN}` },
    ],
  }));
  fs.writeFileSync(path.join(feedbackDir, 'prevention-rules.md'), '# Prevention Rules\n\n## git-workflow\n- Rule: ask before publishing a release\n');
  return { feedbackDir, cwd };
}

function fakeFetch(reply, calls = []) {
  return async (url, init) => {
    calls.push({ url, init });
    return { ok: true, status: 200, json: async () => ({ choices: [{ message: { content: reply } }], usage: { prompt_tokens: 100, completion_tokens: 20 } }) };
  };
}

test('dry run is the default and sends nothing', async () => {
  const { feedbackDir, cwd } = fixture();
  const calls = [];
  const result = await audit.runRuleAudit({ feedbackDir, cwd, env: { SUBQ_API_KEY: 'k' }, fetchImpl: fakeFetch('{}', calls) });
  assert.equal(result.sent, false);
  assert.equal(calls.length, 0);
  assert.equal(result.counts.gates, 2);
  assert.equal(result.provider.name, 'subq');
  assert.match(audit.formatReport(result), /Dry run: nothing was sent/);
});

test('--send redacts secrets, omits temperature, and keeps only grounded findings', async () => {
  const { feedbackDir, cwd } = fixture();
  const calls = [];
  const reply = JSON.stringify({ findings: [
    { category: 'overlap', ids: ['ask-before-publish', 'publish-dup'], confidence: 0.9, explanation: 'Same intent.', suggested_fix: 'Merge them.' },
    { category: 'dead', ids: ['made-up-id'], confidence: 0.8, explanation: 'Invented.' },
    { category: 'style', ids: ['ask-before-publish'], confidence: 0.9, explanation: 'Not a category.' },
  ] });
  const result = await audit.runRuleAudit({ feedbackDir, cwd, send: true, env: { SUBQ_API_KEY: 'k' }, fetchImpl: fakeFetch(reply, calls) });
  assert.equal(calls.length, 1);
  assert.equal(calls[0].url, `${audit.SUBQ_BASE_URL}/chat/completions`);
  const body = JSON.parse(calls[0].init.body);
  assert.equal(body.model, audit.SUBQ_MODEL);
  assert.equal('temperature' in body, false, 'SubQ Savant rejects any temperature but 1');
  assert.ok(!calls[0].init.body.includes(FAKE_TOKEN), 'secrets are redacted before send');
  assert.equal(result.sent, true);
  assert.equal(result.findings.length, 1);
  assert.deepEqual(result.findings[0].ids, ['ask-before-publish', 'publish-dup']);
  assert.equal(result.dropped, 1);
  const report = audit.formatReport(result);
  assert.match(report, /\[overlap\] ask-before-publish, publish-dup/);
  assert.match(report, /Report only: no rule was edited/);
  // Report-only: the gates file is untouched.
  assert.equal(JSON.parse(fs.readFileSync(path.join(feedbackDir, 'auto-promoted-gates.json'), 'utf8')).gates.length, 2);
});

test('a custom OpenAI-compatible endpoint wins over SubQ, and --send without a provider fails clearly', async () => {
  const p = audit.resolveProvider({ SUBQ_API_KEY: 'k', THUMBGATE_AUDIT_BASE_URL: 'http://localhost:8080/v1/', THUMBGATE_AUDIT_MODEL: 'm' });
  assert.deepEqual({ name: p.name, baseUrl: p.baseUrl, model: p.model }, { name: 'custom', baseUrl: 'http://localhost:8080/v1', model: 'm' });
  const { feedbackDir, cwd } = fixture();
  await assert.rejects(audit.runRuleAudit({ feedbackDir, cwd, send: true, env: {}, fetchImpl: fakeFetch('{}') }), /No provider/);
});

test('NVIDIA_API_KEY selects Nemotron on build.nvidia.com, after SubQ and a custom endpoint', () => {
  const p = audit.resolveProvider({ NVIDIA_API_KEY: 'nvapi-test' });
  assert.deepEqual({ name: p.name, baseUrl: p.baseUrl, model: p.model }, { name: 'nvidia', baseUrl: 'https://integrate.api.nvidia.com/v1', model: 'nvidia/nemotron-3-nano-30b-a3b' });
  assert.equal(audit.resolveProvider({ NVIDIA_API_KEY: 'n', SUBQ_API_KEY: 's' }).name, 'subq');
  const or = audit.resolveProvider({ OPENROUTER_API_KEY: 'sk-or-test' });
  assert.deepEqual({ name: or.name, baseUrl: or.baseUrl, model: or.model }, { name: 'openrouter', baseUrl: 'https://openrouter.ai/api/v1', model: 'nvidia/nemotron-3.5-lightning:free' });
  assert.equal(audit.resolveProvider({ OPENROUTER_API_KEY: 'o', NVIDIA_API_KEY: 'n' }).name, 'nvidia');
  assert.equal(audit.resolveProvider({}).name, 'none');
});

test('NEBIUS_API_KEY selects Nebius Token Factory ahead of SubQ, after a custom endpoint', () => {
  const p = audit.resolveProvider({ NEBIUS_API_KEY: 'v1.test', SUBQ_API_KEY: 's' });
  assert.deepEqual({ name: p.name, baseUrl: p.baseUrl, model: p.model }, { name: 'nebius', baseUrl: 'https://api.tokenfactory.us-north1.nebius.com/v1', model: 'zai-org/GLM-5.4' });
  assert.equal(audit.resolveProvider({ NEBIUS_API_KEY: 'k', NEBIUS_MODEL: 'm/x' }).model, 'm/x');
  assert.equal(audit.resolveProvider({ NEBIUS_API_KEY: 'k', THUMBGATE_AUDIT_BASE_URL: 'http://x/v1' }).name, 'custom');
  const gw = audit.resolveProvider({ AI_GATEWAY_API_KEY: 'vck_test', NEBIUS_API_KEY: 'k' });
  assert.deepEqual({ name: gw.name, baseUrl: gw.baseUrl, model: gw.model }, { name: 'vercel-ai-gateway', baseUrl: 'https://ai-gateway.vercel.sh/v1', model: 'nvidia/nemotron-3.5-lightning-free' });
  assert.equal(audit.resolveProvider({ AI_GATEWAY_API_KEY: 'vck_test', THUMBGATE_AI_GATEWAY_MODEL: 'vmc/thumbgate-ops' }).model, 'vmc/thumbgate-ops');
});

test('parseFindings tolerates fenced JSON and rejects prose', () => {
  assert.equal(audit.parseFindings('```json\n{"findings":[{"category":"dead","ids":["a"],"confidence":2}]}\n```').findings[0].confidence, 1);
  assert.match(audit.parseFindings('no json here').parseError, /not JSON/);
});

test('CLI: rule-audit dry run prints counts and sends nothing', () => {
  const { feedbackDir, cwd } = fixture();
  const env = { ...process.env, THUMBGATE_FEEDBACK_DIR: feedbackDir, THUMBGATE_NO_TELEMETRY: '1', DO_NOT_TRACK: '1', AI_GATEWAY_API_KEY: '', VERCEL_AI_GATEWAY_API_KEY: '', NEBIUS_API_KEY: '', SUBQ_API_KEY: '', THUMBGATE_SUBQ_API_KEY: '', NVIDIA_API_KEY: '', NGC_API_KEY: '', OPENROUTER_API_KEY: '', THUMBGATE_AUDIT_BASE_URL: '' };
  const out = JSON.parse(execFileSync(process.execPath, [CLI, 'rule-audit', '--json'], { cwd, env, encoding: 'utf8' }));
  assert.equal(out.sent, false);
  assert.equal(out.counts.gates, 2);
  assert.equal(out.provider.name, 'none');
});

test('chunking: big inputs go out as several small requests with capped output, and findings merge', async () => {
  const { feedbackDir, cwd } = fixture();
  const gatesPath = path.join(feedbackDir, 'auto-promoted-gates.json');
  const doc = JSON.parse(fs.readFileSync(gatesPath, 'utf8'));
  for (let i = 0; i < 60; i += 1) doc.gates.push({ id: `zz-filler-${i}`, active: true, action: 'warn', pattern: `tool-${i}\\s+run`, message: 'x'.repeat(300) });
  fs.writeFileSync(gatesPath, JSON.stringify(doc));
  const calls = [];
  const reply = JSON.stringify({ findings: [{ category: 'overlap', ids: ['ask-before-publish', 'publish-dup'], confidence: 0.6, explanation: 'Same intent.' }] });
  const result = await audit.runRuleAudit({ feedbackDir, cwd, send: true, env: { SUBQ_API_KEY: 'k' }, args: { 'chunk-tokens': '2000' }, fetchImpl: fakeFetch(reply, calls) });
  assert.ok(result.chunks > 1, `expected several chunks, got ${result.chunks}`);
  assert.equal(calls.length, result.chunks);
  for (const c of calls) {
    const body = JSON.parse(c.init.body);
    assert.equal(body.max_tokens, 17000);
    assert.equal(body.stream, true, 'SubQ requests stream so the connection stays alive');
    assert.equal(body.reasoning_effort, 'low');
    assert.ok(body.messages[1].content.length <= 2000 * 4 + 200, 'each request stays under the chunk size');
    assert.match(body.messages[1].content, /^## /, 'each chunk starts with its section heading');
  }
  // The finding is grounded only in the chunk that holds both ids, so it is kept once.
  assert.equal(result.findings.length, 1);
  assert.equal(result.usage.prompt_tokens, 100 * result.chunks);
  assert.match(audit.formatReport(result), /Sent as \d+ requests/);
});

test('chunking: one failed request does not lose the others; all failing throws', async () => {
  const { feedbackDir, cwd } = fixture();
  let n = 0;
  const flaky = async () => {
    n += 1;
    if (n === 1) throw new Error('Failed to fetch');
    return { ok: true, status: 200, json: async () => ({ choices: [{ message: { content: '{"findings":[]}' } }] }) };
  };
  const ok = await audit.runRuleAudit({ feedbackDir, cwd, send: true, env: { SUBQ_API_KEY: 'k' }, args: { 'chunk-tokens': '50' }, fetchImpl: flaky });
  assert.ok(ok.chunks > 1);
  assert.equal(ok.errors.length, 1);
  await assert.rejects(audit.runRuleAudit({ feedbackDir, cwd, send: true, env: { SUBQ_API_KEY: 'k' }, fetchImpl: async () => { throw new Error('down'); } }), /every request/);
});

test('mergeFindings keeps the most confident copy of the same finding', () => {
  const a = { category: 'dead', ids: ['x', 'y'], confidence: 0.4, explanation: 'a' };
  const b = { category: 'dead', ids: ['y', 'x'], confidence: 0.7, explanation: 'b' };
  const c = { category: 'overlap', ids: ['x'], confidence: 0.5, explanation: 'c' };
  const merged = audit.mergeFindings([[a], [b, c]]);
  assert.equal(merged.length, 2);
  assert.equal(merged[0].explanation, 'b');
});

test('--config-gates adds the shipped gates from config/gates', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'tg-cfg-gates-'));
  const longPattern = `(?:${Array.from({ length: 80 }, (_, i) => `alt${i}`).join('|')})`;
  fs.writeFileSync(path.join(root, 'a.json'), JSON.stringify({ version: 1, gates: [
    { id: 'shipped-one', action: 'block', pattern: 'rm\\s+-rf\\s+/', message: 'no' },
    { id: 'scoped', action: 'block', pattern: '.*', toolNames: ['Edit'], requireTaskScope: true, message: 'scope' },
    { id: 'long', action: 'warn', pattern: longPattern, message: 'long' },
  ] }));
  fs.writeFileSync(path.join(root, 'broken.json'), '{');
  const { feedbackDir, cwd } = fixture();
  const input = audit.buildAuditInput({ feedbackDir, cwd, includeConfigGates: true, configGatesDir: root });
  assert.equal(input.counts.configGates, 3);
  assert.match(input.text, /## Shipped gates[\s\S]*a\.json \| shipped-one \| block/);
  assert.ok(input.text.includes('| {"toolNames":["Edit"],"requireTaskScope":true} |'), 'applicability conditions are kept');
  assert.ok(input.text.includes(longPattern), 'long patterns are not cut');
  assert.ok(audit.collectConfigGates().length > 10, 'the repo ships real gates');
});

test('streamed (SSE) replies are read: content deltas joined, usage kept', async () => {
  const { feedbackDir, cwd } = fixture();
  const reply = JSON.stringify({ findings: [{ category: 'overlap', ids: ['ask-before-publish', 'publish-dup'], confidence: 0.7, explanation: 'Same.' }] });
  const half = Math.floor(reply.length / 2);
  const sse = [
    `data: ${JSON.stringify({ choices: [{ delta: { reasoning_content: 'thinking' } }] })}`,
    `data: ${JSON.stringify({ choices: [{ delta: { content: reply.slice(0, half) } }] })}`,
    `data: ${JSON.stringify({ choices: [{ delta: { content: reply.slice(half) }, finish_reason: 'stop' }] })}`,
    `data: ${JSON.stringify({ choices: [], usage: { prompt_tokens: 50, completion_tokens: 9 } })}`,
    'data: [DONE]',
    '',
  ].join('\n');
  const bytes = new TextEncoder().encode(sse);
  const streamFetch = async () => ({
    ok: true,
    status: 200,
    headers: { get: () => 'text/event-stream; charset=utf-8' },
    body: { getReader: () => { let sent = false; return { read: async () => (sent ? { done: true } : ((sent = true), { done: false, value: bytes })) }; } },
  });
  const result = await audit.runRuleAudit({ feedbackDir, cwd, send: true, env: { SUBQ_API_KEY: 'k' }, fetchImpl: streamFetch });
  assert.equal(result.findings.length, 1);
  assert.deepEqual(result.usage, { prompt_tokens: 50, completion_tokens: 9 });
});

test('parseFindings strips think blocks and finds the findings object in prose', () => {
  const reply = '<think>maybe {"a":1} here</think>Sure! {"note":"x"} then {"findings":[{"category":"dead","ids":["g1"],"confidence":0.5,"explanation":"a } b"}]} done';
  const r = audit.parseFindings(reply);
  assert.equal(r.parseError, undefined);
  assert.equal(r.findings[0].ids[0], 'g1');
});
