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

// Drops everything between `<` and `>` one character at a time, so nothing can be rebuilt from leftovers.
function stripTags(value) {
  let out = '';
  let inTag = false;
  for (const ch of String(value)) {
    if (ch === '<') inTag = true;
    else if (ch === '>' && inTag) inTag = false;
    else if (!inTag) out += ch;
  }
  return out;
}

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
  // The warning quotes the person's reason (trailing punctuation trimmed), and the demo builds it the same way.
  // The engine clips warnings at 300 characters (WARNING_TEXT_LIMIT) before the gate hash is shortened here, so a real
  // line equals the demo's full line or a clipped prefix of it, and the person's reason always survives the clip.
  const sameLine = (full, real) => real === full || (real.endsWith('…') && full.startsWith(real.slice(0, -1)) && real.includes('Last time the person said: "'));
  const SAID = `. Last time the person said: "${WHY.replace(/[.!;,\s]+$/, '')}". Ask them before doing this again.`;
  assert.ok(script.includes(`function said() { return '. Last time the person said: "' + lastWhy + '". Ask them before doing this again.'; }`));
  assert.ok(sameLine(`${GATE} WARNING: ${MSG}${SAID} (warn-by-default mode: logged, not blocked; THUMBGATE_STRICT_ENFORCEMENT=1 blocks.)`, s2), s2);
  assert.ok(script.includes("' WARNING: ' + MSG + said() + ' (warn-by-default mode: logged, not blocked; THUMBGATE_STRICT_ENFORCEMENT=1 blocks.)'"));
  assert.ok(sameLine(`${GATE} WARNING: ${MSG}${SAID} (same action written another way; warning only until THUMBGATE_INTENT_GATES=enforce)`, rw), rw);
  assert.ok(script.includes("' WARNING: ' + MSG + said() + ' (same action written another way; warning only until THUMBGATE_INTENT_GATES=enforce)'"));
  assert.equal(unhash(deny.permissionDecisionReason.split('\n')[0]), `${GATE} ${MSG}${SAID}`);
  assert.equal(unhash(deny.permissionDecisionReason.split('\n')[1]), 'Approve: npx thumbgate unblock auto-node-scripts-migrate-js-env-prod-force-… --reason "<why>" --ttl 1h, then retry.');
  assert.ok(script.includes("'Approve: npx thumbgate unblock auto-node-scripts-migrate-js-env-prod-force-… --reason \"<why>\" --ttl 1h, then retry.'"));
  assert.match(s2, /Last time the person said: "Wrong database/, 'the gate warning quotes the reason, and the demo says so');
  assert.match(rw, /Last time the person said: "Wrong database/, 'a reworded repeat hears the reason too');
  assert.match(script, /with your reason in your words/);
});

test('the foresight walk-through shows the formatter\'s own output for its history', () => {
  // History in the walk-through: a revert in session 1, a clean session 2, a revert in session 3.
  const DAY = 864e5; const now = Date.parse('2026-12-12T12:00:00Z');
  const sessions = [3, 2, 1].map((d, i) => ({ sessionId: `s${i + 1}`, at: now - d * DAY }));
  const rows = ['s1', 's3'].map((s) => ({ kind: 'revert', fingerprint: 'revert:src.auth', sessionId: s }));
  assert.equal(passive.buildForesight(rows.slice(0, 1), sessions.slice(0, 2), { now }).length, 0, 'one revert is not yet a pattern');
  const entries = passive.buildForesight(rows, sessions, { now });
  assert.equal(entries.length, 1);
  const fsScript = html.slice(html.indexOf('(function initForesightDemo()'), html.indexOf('// "Watch it block rm -rf"'));
  assert.ok(fsScript.includes(`const LINE = '  1. ${passive.formatLine(entries[0])}';`));
  assert.ok(fsScript.includes("const HEAD = 'ThumbGate foresight (predictions from past sessions in this project, not rules; THUMBGATE_FORESIGHT=0 turns off):';"));
  // The revert the walk-through shows is one the scanner recognises.
  const src = fs.readFileSync(path.join(__dirname, '..', 'scripts', 'passive-learn.js'), 'utf8');
  assert.match(src, /restore\\s\+\(\?!--staged\)/);
  assert.match(html, /Advisory: it blocks nothing\./);
  const readme = fs.readFileSync(path.join(__dirname, '..', 'README.md'), 'utf8');
  const twoOfFive = passive.buildForesight(['s1', 's3', 's4'].map((s) => ({ kind: 'revert', fingerprint: 'revert:src.auth', sessionId: s })),
    [1, 2, 3, 4, 5].map((i) => ({ sessionId: `s${i}`, at: now - i * DAY })), { now });
  assert.ok(readme.includes(`  1. ${passive.formatLine(twoOfFive[0])}`), 'the README shows the formatter\'s line');
});

test('the foresight walk-through steps to the reminder and starts over', () => {
  const fsScript = html.slice(html.indexOf('(function initForesightDemo()'), html.indexOf('// "Watch it block rm -rf"'));
  const nodes = {};
  const mk = (id) => (nodes[id] = { id, hidden: false, children: [], _text: '', listeners: {},
    set innerHTML(v) { this.children = []; this._text = stripTags(v); }, get innerHTML() { return this._text; },
    get textContent() { return this._text + this.children.map((c) => c.textContent || '').join('\n'); },
    appendChild(c) { this.children.push(c); return c; }, get lastElementChild() { return this.children[this.children.length - 1]; },
    addEventListener(t, f) { this.listeners[t] = f; }, click() { this.listeners.click(); }, focus() {}, scrollIntoView() {} });
  mk('fs-term').innerHTML = '<p>Session 1</p>'; mk('fs-next'); mk('fs-reset').hidden = true;
  const document = { getElementById: (id) => nodes[id] || null, createElement: () => ({ className: '', textContent: '', scrollIntoView() {} }) };
  new Function('document', 'window', fsScript)(document, {});
  nodes['fs-next'].click(); nodes['fs-next'].click();
  assert.doesNotMatch(nodes['fs-term'].textContent, /ThumbGate foresight/, 'no reminder before the pattern repeats');
  nodes['fs-next'].click();
  assert.match(nodes['fs-term'].textContent, /reverted in 2 of 3 recent sessions/);
  assert.equal(nodes['fs-next'].hidden, true); assert.equal(nodes['fs-reset'].hidden, false);
  nodes['fs-reset'].click();
  assert.equal(nodes['fs-term'].textContent, 'Session 1');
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
      set innerHTML(v) { this.children = []; this._text = stripTags(v); }, get innerHTML() { return this._text; },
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
  assert.match(t, /--force --env prod\n⚠ [^\n]*Last time the person said: "Wrong database/);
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
