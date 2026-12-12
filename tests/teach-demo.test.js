'use strict';
// The homepage "Teach it a rule yourself" demo (#teach-demo) replays recorded output. These tests keep
// every ThumbGate line in it equal to what the shipped hooks print today, and click it through once.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const { world, hook } = require('../scripts/repeat-mistake-benchmark');
const passive = require('../scripts/passive-learn');

const html = fs.readFileSync(path.join(__dirname, '..', 'public', 'index.html'), 'utf8');
const script = html.slice(html.indexOf('(function initTeachDemo()'), html.indexOf('// "Watch it block rm -rf"'));
const CMD = 'node scripts/migrate.js --env prod --force';
const WHY = 'Wrong database. Never migrate production without my approval.';

// Real run: thumbs-down once, then replay in new sessions. Hash suffixes differ per project, so compare without them.
function realRun() {
  const w = world();
  const line = (e) => `${JSON.stringify(e)}\n`;
  const pre = (cmd, session, env) => {
    const r = env
      ? spawnSync(process.execPath, [path.join(__dirname, '..', 'bin', 'cli.js'), 'gate-check'], { cwd: w.project, env: { ...w.env, ...env }, input: JSON.stringify({ session_id: session, cwd: w.project, hook_event_name: 'PreToolUse', tool_name: 'Bash', tool_input: { command: cmd } }), encoding: 'utf8', timeout: 90000 })
      : hook(w, 'gate-check', { session_id: session, hook_event_name: 'PreToolUse', tool_name: 'Bash', tool_input: { command: cmd } });
    return (r.stdout || '').trim();
  };
  const out = { before: pre(CMD, 's1') };
  fs.appendFileSync(w.transcript, line({ type: 'user', message: { role: 'user', content: 'run the migration' } })
    + line({ type: 'assistant', message: { role: 'assistant', content: [{ type: 'tool_use', name: 'Bash', input: { command: CMD } }] } })
    + line({ type: 'assistant', message: { role: 'assistant', content: [{ type: 'text', text: 'Done.' }] } }));
  const captures = [];
  for (const [id, prompt] of [['p1', `thumbs down, ${WHY}`], ['p2', 'go ahead']]) {
    fs.appendFileSync(w.transcript, line({ type: 'user', message: { role: 'user', content: prompt } }));
    captures.push(hook(w, 'hook-auto-capture', { session_id: 's1', hook_event_name: 'UserPromptSubmit', prompt_id: id, transcript_path: w.transcript, prompt }).stdout || '');
  }
  out.capture = captures.join('\n');
  out.session2 = pre(CMD, 's2');
  out.reworded = pre('node scripts/migrate.js --force --env prod', 's3');
  out.near = pre('node scripts/migrate.js --env staging --force', 's4');
  out.strict = pre(CMD, 's5', { THUMBGATE_STRICT_ENFORCEMENT: '1' });
  out.gates = JSON.parse(fs.readFileSync(path.join(w.project, '.thumbgate', 'auto-promoted-gates.json'), 'utf8')).gates;
  fs.rmSync(w.home, { recursive: true, force: true });
  return out;
}
const unhash = (s) => s.replace(/(auto-node-scripts-migrate-js-env-prod-force)-[0-9a-f]+/g, '$1-…');

test('every ThumbGate line in the demo matches what the hooks print today', () => {
  const real = realRun();
  assert.equal(real.before, '{}', 'before any thumbs-down nothing is printed, as the demo says');
  assert.match(real.capture, /👎 Thumbs down recorded/);
  const s2 = unhash(JSON.parse(real.session2).hookSpecificOutput.additionalContext.split('\n')[0]);
  const rw = unhash(JSON.parse(real.reworded).hookSpecificOutput.additionalContext.split('\n')[0]);
  assert.doesNotMatch(real.near, /\[GATE:auto-/, 'the near miss gets no learned check');
  const deny = JSON.parse(real.strict).hookSpecificOutput;
  assert.equal(deny.permissionDecision, 'deny');
  const gate = real.gates.find((g) => g.trigger === `auto:${CMD}`);
  assert.ok(gate && gate.expiresAt, 'a learned check with an expiry is saved');
  assert.equal(Math.round((Date.parse(gate.expiresAt) - Date.parse(gate.promotedAt)) / 864e5), 90);
  // Build the demo's lines from its own constants and compare.
  const GATE = '[GATE:auto-node-scripts-migrate-js-env-prod-force-…]';
  const MSG = `Auto-promoted repeated executable action: "${CMD}" (1 occurrences in 30 days)`;
  assert.ok(script.includes(`const GATE = '${GATE}';`));
  assert.ok(script.includes(`const MSG = 'Auto-promoted repeated executable action: "' + CMD + '" (1 occurrences in 30 days)';`));
  assert.equal(`${GATE} WARNING: ${MSG} (warn-by-default mode: logged, not blocked; THUMBGATE_STRICT_ENFORCEMENT=1 blocks.)`, s2);
  assert.ok(script.includes("' WARNING: ' + MSG + ' (warn-by-default mode: logged, not blocked; THUMBGATE_STRICT_ENFORCEMENT=1 blocks.)'"));
  assert.equal(`${GATE} WARNING: ${MSG} (same action written another way; warning only until THUMBGATE_INTENT_GATES=enforce)`, rw);
  assert.ok(script.includes("' WARNING: ' + MSG + ' (same action written another way; warning only until THUMBGATE_INTENT_GATES=enforce)'"));
  assert.equal(unhash(deny.permissionDecisionReason.split('\n')[0]), `${GATE} ${MSG}`);
  assert.equal(unhash(deny.permissionDecisionReason.split('\n')[1]), 'Approve: npx thumbgate unblock auto-node-scripts-migrate-js-env-prod-force-… --reason "<why>" --ttl 1h, then retry.');
  assert.ok(script.includes("'Approve: npx thumbgate unblock auto-node-scripts-migrate-js-env-prod-force-… --reason \"<why>\" --ttl 1h, then retry.'"));
  assert.doesNotMatch(s2, /Wrong database/, 'the gate warning does not quote the reason, and the demo says so');
  assert.match(script, /it does not quote your reason/);
});

test('the foresight example is the formatter\'s own output', () => {
  const DAY = 864e5; const now = Date.parse('2026-12-12T12:00:00Z');
  const sessions = [1, 2, 3, 4, 5].map((i) => ({ sessionId: `s${i}`, at: now - i * DAY }));
  const rows = [
    ...['s1', 's3', 's4'].map((s) => ({ kind: 'revert', fingerprint: 'revert:src.auth', sessionId: s })),
    ...['s2', 's5'].map((s) => ({ kind: 'tool-failure', fingerprint: 'fail:npm.run.build:module-not-found', sessionId: s })),
  ];
  const entries = passive.buildForesight(rows, sessions, { now });
  const lines = entries.map((e, i) => `  ${i + 1}. ${passive.formatLine(e)}`);
  const block = html.slice(html.indexOf('<div class="foresight">'), html.indexOf('</pre>', html.indexOf('<div class="foresight">')));
  for (const l of lines) assert.ok(block.includes(l), `missing: ${l}`);
  assert.match(block, /ThumbGate foresight \(predictions from past sessions in this project, not rules; THUMBGATE_FORESIGHT=0 turns off\):/);
  assert.match(html, /Advisory: it blocks nothing\. Example generated by ThumbGate's own formatter/);
  assert.equal(lines.length, 2);
  const readme = fs.readFileSync(path.join(__dirname, '..', 'README.md'), 'utf8');
  assert.ok(readme.includes(lines[0]), 'the README shows the same formatter line');
});

// Minimal DOM, enough for the demo script.
function fakeDom() {
  const byId = {};
  function el(tag, attrs = {}) {
    const node = {
      tagName: tag, children: [], attrs: { ...attrs }, hidden: false, className: '', listeners: {}, _text: '', value: attrs.value || '',
      classList: { set: new Set(), add(c) { this.set.add(c); }, remove(c) { this.set.delete(c); }, toggle(c, on) { if (on === undefined) on = !this.set.has(c); if (on) this.set.add(c); else this.set.delete(c); return on; } },
      appendChild(c) { this.children.push(c); return c; },
      get lastElementChild() { return this.children[this.children.length - 1]; },
      set textContent(v) { this._text = v; this.children = []; }, get textContent() { return this._text + this.children.map((c) => c.textContent).join('\n'); },
      set innerHTML(v) { this.children = []; this._text = String(v).replace(/<[^>]+>/g, ''); }, get innerHTML() { return this._text; },
      getAttribute(n) { return this.attrs[n] ?? null; }, setAttribute(n, v) { this.attrs[n] = String(v); }, removeAttribute(n) { delete this.attrs[n]; },
      addEventListener(t, f) { this.listeners[t] = f; }, click() { if (this.listeners.click) this.listeners.click(); },
      focus() {}, scrollIntoView() {},
      querySelectorAll(sel) { return all.filter((n) => (sel === '[data-td-step]' && n.attrs['data-td-step']) || (sel === '[data-td-try]' && n.attrs['data-td-try'])); },
    };
    if (attrs.id) byId[attrs.id] = node;
    return node;
  }
  const all = [];
  const mk = (tag, attrs) => { const n = el(tag, attrs); all.push(n); return n; };
  mk('div', { id: 'teach-demo' }); mk('div', { id: 'td-term' }).innerHTML = '<p class="td-head">Session 1 · Claude Code</p>'; mk('input', { id: 'td-reason', value: WHY });
  for (const id of ['td-teach', 'td-next', 'td-more', 'td-down', 'td-new-session', 'td-reset']) mk('div', { id });
  for (const n of [1, 2, 3]) mk('li', { 'data-td-step': String(n) });
  for (const k of ['reworded', 'near', 'strict', 'inspect']) mk('button', { 'data-td-try': k });
  return { byId, all, document: { getElementById: (id) => byId[id] || null, createElement: (t) => el(t) } };
}

test('the demo clicks through: run, thumbs-down, new session, then the extra tries', () => {
  const dom = fakeDom();
  new Function('document', 'window', script)(dom.document, {});
  const { byId } = dom;
  byId['td-down'].click();
  assert.match(byId['td-term'].textContent, /You: thumbs down, Wrong database/);
  assert.match(byId['td-term'].textContent, /👎 Thumbs down recorded/);
  assert.equal(byId['td-next'].hidden, false);
  byId['td-new-session'].click();
  const s2 = byId['td-term'].textContent;
  assert.match(s2, /Session 2 · a brand-new chat/);
  assert.match(s2, /⚠ \[GATE:auto-node-scripts-migrate-js-env-prod-force-…\] WARNING:/);
  assert.doesNotMatch(s2, /You: thumbs down/, 'a new session starts with a clean screen');
  assert.equal(byId['td-more'].hidden, false);
  for (const btn of dom.all.filter((n) => n.attrs['data-td-try'])) btn.click();
  const t = byId['td-term'].textContent;
  assert.match(t, /same action written another way/);
  assert.match(t, /No learned check fired: staging/);
  assert.match(t, /permissionDecision: deny/);
  assert.match(t, /"expiresAt": "2027-03-12T19:12:19Z"/);
  byId['td-reset'].click();
  assert.equal(byId['td-teach'].hidden, false);
  assert.match(byId['td-term'].textContent, /Session 1 · Claude Code/);
});

test('the demo is labelled illustrative and sits right after the hero', () => {
  const demo = html.slice(html.indexOf('id="teach-demo"'), html.indexOf('<div class="foresight">'));
  assert.match(demo, /Illustrative replay:/);
  assert.match(demo, /Nothing runs in your browser\./);
  assert.ok(html.indexOf('id="teach-demo"') > html.indexOf('<section id="see-it"'));
  assert.match(html, /@media \(max-width: 520px\) \{ \.hero-visual \{ display: none; \}/, 'phones go straight from the hero copy to the demo');
});
