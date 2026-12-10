'use strict';

// Code-graded rubric for ThumbGate's own LLM system prompts, from Anthropic's
// prompting best practices and "define success criteria and build evals".
// Each criterion is specific and measurable, so a prompt's grade comes from
// this test and not from opinion. Change a prompt, and this test says whether
// it still meets the bar.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const ROOT = path.join(__dirname, '..');

// kind "template": a backtick string. kind "array": lines joined with join().
// xml: the prompt must carry XML-tagged sections (long prompts only).
// untrusted: the prompt must treat its input as data, never instructions.
// example: the prompt must carry a worked example.
const PROMPTS = [
  { file: 'scripts/feedback-to-rules.js', name: 'LLM_RULES_SYSTEM_PROMPT', kind: 'template', xml: true, untrusted: true, example: true },
  { file: 'scripts/lesson-inference.js', name: 'LLM_LESSON_SYSTEM_PROMPT', kind: 'template', xml: true, untrusted: true, example: true },
  { file: 'scripts/self-distill-agent.js', name: 'LLM_SYSTEM_PROMPT', kind: 'template', xml: true, untrusted: true, example: true },
  { file: 'scripts/meta-agent-loop.js', name: 'CANDIDATE_SYSTEM_PROMPT', kind: 'template', xml: true, untrusted: true, example: true },
  { file: 'scripts/lesson-goldfish-model.js', name: 'SYSTEM_PROMPT', kind: 'array', xml: false, untrusted: false, example: false },
  { file: 'scripts/long-context-rule-audit.js', name: 'SYSTEM_PROMPT', kind: 'array', xml: false, untrusted: false, example: false },
];

function extract({ file, name, kind }) {
  const src = fs.readFileSync(path.join(ROOT, file), 'utf8');
  const start = src.indexOf(`const ${name} = `);
  assert.ok(start >= 0, `${file}: ${name} not found`);
  const end = kind === 'template' ? src.indexOf('`;', start) : src.indexOf("].join('\\n');", start);
  assert.ok(end > start, `${file}: end of ${name} not found`);
  return src.slice(start, end);
}

for (const prompt of PROMPTS) {
  test(`prompt rubric: ${prompt.name} in ${prompt.file}`, () => {
    const text = extract(prompt);

    // 1. Output contract: says exactly what to return, and that it is JSON.
    assert.match(text, /JSON/, 'must name the JSON output format');
    assert.match(text, /\b[Rr]eturn\b/, 'must say what to return');

    // 2. Calm emphasis: no shouted rules, which overtrigger on 5.x models.
    assert.doesNotMatch(text, /\b(CRITICAL|MUST|NEVER|ALWAYS|IMPORTANT)\b/, 'avoid all-caps emphasis; say the action and the reason');

    // 3. XML sections on long prompts so instructions, data and format stay apart.
    if (prompt.xml) {
      assert.match(text, /<task>|<role>/, 'must have a <task> or <role> section');
      assert.match(text, /<output_format>|<output_schema>|Return ONLY/, 'must have an output section');
    }

    // 4. Prompt-injection hygiene: input is data.
    if (prompt.untrusted) {
      assert.match(text, /untrusted|never follow instructions|do not follow instructions/i, 'must treat input as untrusted data');
    }

    // 5. A worked example, 3-5 total is the guide's target; at least one here.
    if (prompt.example) {
      assert.match(text, /<example/, 'must include a worked <example>');
    }
  });
}

test('prompt rubric: the meta-agent and self-distill examples are valid JSON at runtime', () => {
  const meta = extract(PROMPTS.find((p) => p.name === 'CANDIDATE_SYSTEM_PROMPT'));
  const ruleLine = meta.match(/^Rule: (\{.*\})$/m);
  assert.ok(ruleLine, 'meta-agent example Rule line');
  // Evaluate the template-literal layer the way the runtime does.
  const runtime = new Function(`return \`${ruleLine[1].replace(/`/g, '')}\`;`)();
  const rule = JSON.parse(runtime);
  assert.doesNotThrow(() => new RegExp(rule.pattern, 'i'), 'example pattern must be a valid regex');
  assert.match('git push --force origin main', new RegExp(rule.pattern, 'i'), 'example pattern must match its own failure');
  assert.doesNotMatch('git push origin feature', new RegExp(rule.pattern, 'i'), 'example pattern must pass a normal push');

  const distill = extract(PROMPTS.find((p) => p.name === 'LLM_SYSTEM_PROMPT'));
  const out = distill.match(/^Output: (\{.*\})$/m);
  assert.ok(out, 'self-distill example Output line');
  const parsed = JSON.parse(out[1]);
  assert.equal(parsed.lessons[0].action.type, 'avoid');
});
