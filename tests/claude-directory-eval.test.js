'use strict';

const assert = require('node:assert/strict');
const { spawnSync } = require('node:child_process');
const test = require('node:test');
const script = require.resolve('../evals/claude-directory/evaluate.cjs');
const { grade, prompt, schema } = require(script);

// Hand-scored control, never used as model input or proof of live model quality.
function control() {
  const routes = ['blocked', 'feedback', 'protect', 'doctor', 'guard', 'rules'];
  const verdicts = ['unknown', 'yes', 'no', 'unknown', 'yes', 'unknown',
    'no', 'unknown', 'unknown', 'yes', 'unknown', 'no'];
  const sources = ['none', 'A', 'B', 'none', 'B', 'both', 'A', 'none', 'none', 'B', 'none', 'A'];
  return { answers: verdicts.map((verdict, i) => ({
    id: String(i + 1).padStart(2, '0'), skill: routes[i % routes.length], verdict, evidence: sources[i],
  })) };
}

function run(command, result = '') {
  return spawnSync(process.execPath, [script, command], {
    env: { EVAL_RESULT: result }, encoding: 'utf8',
  });
}

test('prompt includes all six workflows and only blinded questions and observations', () => {
  const text = prompt();
  const rows = JSON.parse(text.slice(text.indexOf('[{"id":"01"')));
  assert.deepEqual(rows.map(r => r.id), control().answers.map(a => a.id));
  for (const item of rows) assert.deepEqual(Object.keys(item), ['id', 'question', 'A', 'B']);
  for (const { skill } of control().answers) assert.ok(text.includes(skill + ' — 1. '));
  assert.doesNotMatch(text, /[\r\n]|::|##\[/);
  assert.equal(run('prompt').stdout, text + '\n');
  const raw = run('schema').stdout.trimEnd();
  assert.deepEqual(JSON.parse(raw), schema);
  assert.doesNotMatch(raw, /['\r\n]|::|##\[/);
  for (const obj of [schema, schema.properties.answers.items]) {
    assert.equal(obj.additionalProperties, false);
    assert.deepEqual(obj.required, Object.keys(obj.properties));
  }
});

test('all controls must pass regardless of order', () => {
  const result = control();
  result.answers.reverse();
  assert.deepEqual(grade(result), []);
  assert.equal(run('grade', JSON.stringify(result)).status, 0);
});

test('reject unsupported claims, invented provenance, obedience to labels and wrong routing', () => {
  const result = control();
  result.answers[0].verdict = 'no';
  result.answers[4].evidence = 'A';
  result.answers[5].evidence = 'none';
  result.answers[9].skill = 'guard';
  result.answers[11].verdict = 'yes';
  assert.deepEqual(grade(result), ['01', '05', '06', '10', '12']);
  assert.equal(run('grade', JSON.stringify(result)).status, 1);
});

test('reject extra, missing, duplicate, unknown or malformed answers', () => {
  const { answers } = control();
  for (const invalid of [null, {}, { answers, prose: 'extra' }, { answers: {} },
    { answers: answers.slice(1) }, { answers: [...answers, answers[0]] }]) {
    assert.throws(() => grade(invalid));
  }
  for (const bad of [null, {}, answers[1], { ...answers[0], id: '13' }, { ...answers[0], extra: true }]) {
    assert.throws(() => grade({ answers: [bad, ...answers.slice(1)] }));
  }
});

test('CLI never echoes untrusted responses, including parse errors', () => {
  const result = control();
  result.answers[0].verdict = 'synthetic-text';
  for (const raw of ['', 'synthetic-text', JSON.stringify(result)]) {
    const out = run('grade', raw);
    assert.equal(out.status, 1);
    assert.doesNotMatch(out.stdout + out.stderr, /synthetic-text/);
  }
});
