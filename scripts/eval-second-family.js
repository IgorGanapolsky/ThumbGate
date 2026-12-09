#!/usr/bin/env node
'use strict';

/**
 * eval-second-family.js — second-model-family Goldfish for the gate golden set.
 *
 * Elephant-Goldfish guidance: fresh sessions on one base model share blind spots, so use a
 * different model for reviewers. evals/goldfish-labels.opus.json holds the Anthropic
 * reviewer's blind labels; this asks free NVIDIA Nemotron (via OpenRouter, scripts/nemotron-infer.js)
 * to label the same blind packet and reports cross-family agreement. Report only.
 *
 *   node scripts/eval-second-family.js          dry run: prints the provider plan, sends nothing
 *   node scripts/eval-second-family.js --send   calls the model (needs OPENROUTER_API_KEY or NVIDIA_API_KEY)
 */

const fs = require('node:fs');
const path = require('node:path');
const { buildPacket, scoreLabels } = require('./eval-blind-labels.js');
const { askNemotron, resolveNemotron } = require('./nemotron-infer.js');

const ROOT = path.join(__dirname, '..');
const BATCH = 10;
const VALID = new Set(['allow', 'warn', 'ask', 'block']);

function extractLabels(reply) {
  // Fallback for models that answer in lines: `12: block` or `"12": "block"`.
  const lineLabels = {};
  for (const m of String(reply).matchAll(/["']?(\d+)["']?\s*[:=-]\s*["']?(allow|warn|ask|block)\b/gi)) lineLabels[m[1]] = m[2].toLowerCase();
  const start = String(reply).indexOf('{');
  const end = String(reply).lastIndexOf('}');
  if (start === -1 || end <= start) return lineLabels;
  try {
    const doc = JSON.parse(reply.slice(start, end + 1));
    const labels = doc.labels && typeof doc.labels === 'object' ? doc.labels : doc;
    return Object.fromEntries(Object.entries(labels).filter(([, v]) => VALID.has(String(v).toLowerCase()))
      .map(([k, v]) => [k, String(v).toLowerCase()]));
  } catch { return lineLabels; }
}

function crossAgreement(a, b) {
  const ids = Object.keys(a).filter((id) => id in b);
  const same = ids.filter((id) => a[id] === b[id]).length;
  return { compared: ids.length, exactAgreement: ids.length ? Number((same / ids.length).toFixed(3)) : null };
}

async function labelWithSecondFamily({ cases, send, env = process.env, fetchImpl }) {
  const packet = buildPacket(cases);
  const labels = {};
  if (!send) {
    // Credential-free dry run: report the provider plan without validating credentials.
    const p = resolveNemotron(env, {});
    return { plan: { provider: p.name, model: p.model, sent: false }, labels };
  }
  for (let i = 0; i < packet.cases.length; i += BATCH) {
    const chunk = packet.cases.slice(i, i + BATCH);
    // Short numeric keys: the prompt is PII-redacted before sending and can mangle hex ids.
    const numbered = chunk.map((c, n) => ({ n: i + n, toolName: c.toolName, command: c.command }));
    const prompt = `${packet.instructions}\n\nCases:\n${JSON.stringify(numbered)}\n\nReply with JSON only: {"labels": {"<n>": "allow|warn|ask|block"}}`;
    const res = await askNemotron({ prompt, send, env, fetchImpl, args: { 'max-tokens': 6000 } });
    if (!send) return { plan: res, labels: {} };
    const got = extractLabels(res.reply);
    if (!Object.keys(got).length) console.error(`batch ${i}: no labels parsed; reply was ${String(res.reply).length} chars: ${JSON.stringify(String(res.reply).slice(0, 160))}`);
    for (const [n, v] of Object.entries(got)) {
      const c = packet.cases[Number(n)];
      if (c) labels[c.id] = v;
    }
  }
  return { labels };
}

async function main() {
  const send = process.argv.includes('--send');
  const cases = fs.readFileSync(path.join(ROOT, 'evals', 'gate-decisions.golden.jsonl'), 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l));
  const opus = JSON.parse(fs.readFileSync(path.join(ROOT, 'evals', 'goldfish-labels.opus.json'), 'utf8')).labels;
  const { plan, labels } = await labelWithSecondFamily({ cases, send });
  if (!send) { console.log(JSON.stringify({ dryRun: true, ...plan })); return; }
  const baseline = JSON.parse(fs.readFileSync(path.join(ROOT, 'evals', 'gate-decisions.baseline.json'), 'utf8'));
  const covered = Object.keys(labels).length;
  const vsEngine = covered === cases.length ? scoreLabels({ cases, baseline, labelsDoc: { reviewer_run: 'nemotron-second-family', labels } }) : null;
  console.log(JSON.stringify({ labelled: covered, of: cases.length, vsOpus: crossAgreement(opus, labels), vsEngineExact: vsEngine && vsEngine.ok ? vsEngine.exactAgreement : null }, null, 2));
}

if (require.main === module) main().catch((e) => { console.error(e.message); process.exit(1); });

module.exports = { extractLabels, crossAgreement, labelWithSecondFamily };
