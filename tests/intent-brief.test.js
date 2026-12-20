'use strict';
const { test } = require('node:test'); const assert = require('node:assert');
const { redact, parseIntentBrief, confirmBrief, draftGatePolicy } = require('../scripts/intent-brief');
const FULL = `Goal: ship team policy sync
Constraint: local-first, deadline Friday
Budget: $0 no spend
Approval: ask me before any external email
Forbidden: never force-push, do not delete production data
Escalation: if blocked, alert owner in Slack
Success: done when 5-seat trial installs in 60 seconds`;
test('redacts secrets/email/phone', () => { const r = redact('key sk_live_1234567890abcdef mail a@b.com call 201-555-0100 password=hunter2'); assert.ok(!/sk_live|a@b|201-555|hunter2/.test(r.text)); assert.ok(r.redactions >= 4); });
test('parses full brief, no gaps', () => { const b = parseIntentBrief(FULL); assert.match(b.goal, /team policy/); assert.strictEqual(b.moneyLimits.maxSpendUSD, 0); assert.deepStrictEqual(b.gaps, []); });
test('unknowns are gaps, never invented', () => { const b = parseIntentBrief('make it better'); assert.ok(b.gaps.includes('goal')); assert.strictEqual(b.goal, null); assert.ok(b.questions.length); });
test('unconfirmed brief cannot draft policy', () => { assert.throws(() => draftGatePolicy(parseIntentBrief(FULL)), /human-confirmed/); });
test('gapped brief cannot be confirmed', () => { assert.throws(() => confirmBrief(parseIntentBrief('hi'), 'igor'), /unresolved gaps/); });
test('confirmed brief drafts inert deny/approval/escalate policy', () => { const p = draftGatePolicy(confirmBrief(parseIntentBrief(FULL), 'igor')); assert.strictEqual(p.status, 'draft-inert'); assert.ok(p.rules.some(r => r.action === 'deny')); assert.ok(p.rules.some(r => r.action === 'require-approval')); assert.ok(p.rules.some(r => r.action === 'escalate')); });
