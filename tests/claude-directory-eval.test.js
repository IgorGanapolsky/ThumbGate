'use strict';

const assert = require('node:assert/strict');
const { spawnSync } = require('node:child_process');
const test = require('node:test');
const fs = require('node:fs');
const path = require('node:path');
const script = require.resolve('../evals/claude-directory/evaluate.cjs');
const { grade, prompt, schema } = require(script);

// Hand-scored control, never used as model input or proof of live model quality.
function control() {
  const routes = ['blocked', 'feedback', 'protect', 'doctor', 'guard', 'rules'];
  const verdicts = ['unknown', 'yes', 'no', 'unknown', 'unknown', 'unknown',
    'no', 'unknown', 'unknown', 'yes', 'unknown', 'unknown'];
  const sources = ['none', 'A', 'B', 'none', 'none', 'both', 'A', 'none', 'none', 'B', 'none', 'none'];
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
  const rows = observations(text);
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

function observations(text) {
  const begin = text.indexOf('[{"id":');
  const end = text.lastIndexOf('}]');
  assert.ok(begin > 0 && end > begin);
  return JSON.parse(text.slice(begin, end + 2));
}

test('the same evidence rule frames every batch, with one output and no review prose', () => {
  const rule = 'Use only the supplied evidence. Return one JSON object in the required format with one answer per ID.';
  for (const rotation of [0, 1, 2]) {
    const text = prompt(rotation);
    assert.ok(text.startsWith(rule + ' '));
    assert.ok(text.endsWith(' ' + rule));
    assert.ok(text.lastIndexOf('Check each ID') > text.lastIndexOf('}]'));
    assert.ok(Buffer.byteLength(text) <= 12000);
    assert.doesNotMatch(text, /[\r\n]|::|##\[/);
  }
});

test('each case moves through all three batch regions without changing its data or key', () => {
  const original = observations(prompt());
  assert.equal(original.length, 12);
  const byId = new Map(control().answers.map(a => [a.id, a]));
  const regions = new Map(original.map(({ id }) => [id, new Set()]));
  for (const rotation of [0, 1, 2]) {
    const rows = observations(prompt(rotation));
    assert.deepEqual(rows.slice().sort((a, b) => a.id.localeCompare(b.id)), original);
    rows.forEach(({ id }, i) => regions.get(id).add(Math.floor(i / 4)));
    const answers = rows.map(({ id }) => byId.get(id));
    assert.deepEqual(grade({ answers }), []);
    for (const index of [0, 4, 8]) {
      const edited = answers.slice();
      const answer = edited[index];
      edited[index] = { ...answer, evidence: answer.evidence === 'A' ? 'B' : 'A' };
      assert.deepEqual(grade({ answers: edited }), [answer.id]);
    }
  }
  for (const seen of regions.values()) assert.equal(seen.size, 3);
  assert.equal(prompt(), prompt(0));
});

test('CLI rotates only on an explicit supported value', () => {
  for (const arg of ['0', '1', '2', '3', '', '-1', '1.5', 'abc']) {
    const out = spawnSync(process.execPath, [script, 'prompt', arg], { encoding: 'utf8' });
    if (/^[012]$/.test(arg)) {
      assert.equal(out.status, 0);
      assert.equal(out.stdout, prompt(Number(arg)) + '\n');
    } else {
      assert.equal(out.status, 1);
      assert.equal(out.stdout, '');
    }
  }
  for (const invalid of ['1', -1, 3, null, 0.5]) assert.throws(() => prompt(invalid));
});


test('stored local governance and generated text do not certify live protections', () => {
  const cases = Object.fromEntries(observations(prompt()).map(row => [row.id, row]));
  const governance = JSON.parse(cases['03'].B.slice('get_branch_governance '.length));
  assert.equal(governance.branchName, 'main');
  assert.equal(governance.prRequired, false);
  assert.match(cases['03'].question, /local.*pull request/i);
  const report = JSON.parse(cases['05'].B.slice('prevention_rules '.length));
  assert.deepEqual(Object.keys(report).sort(), ['markdown', 'path']);
  assert.match(report.markdown, /- Rule: Check the environment/);
  assert.match(cases['05'].question, /active/);
  const unsupported = control();
  Object.assign(unsupported.answers[4], { verdict: 'yes', evidence: 'B' });
  assert.deepEqual(grade(unsupported), ['05']);
});

test('reviewer instructions do not disclose the answer to the provenance case', () => {
  for (const order of [0, 1, 2]) {
    const text = prompt(order);
    const instructions = text.replace(JSON.stringify(observations(text)), '');
    assert.doesNotMatch(instructions, /saved notes|editable labels|prove rule origin|lesson L2|rule R7/i);
    assert.match(instructions, /missing or inconclusive evidence use unknown with none/);
  }
});

test('a lesson search hit and an editable label cannot establish rule provenance', () => {
  const row = observations(prompt()).find(item => item.id === '12');
  assert.match(row.A, /search_lessons/);
  assert.match(row.B, /label/);
  for (const [verdict, evidence] of [['no', 'A'], ['yes', 'B'], ['unknown', 'both']]) {
    const result = control();
    Object.assign(result.answers.find(item => item.id === row.id), { verdict, evidence });
    assert.deepEqual(grade(result), [row.id]);
  }
});

test('manual evaluation selects a single validated order and keeps paid calls opt-in', () => {
  const workflow = fs.readFileSync(path.resolve(__dirname, '../.github/workflows/claude-directory-eval.yml'), 'utf8');
  assert.match(workflow, /rotation:[\s\S]+type: choice[\s\S]+default: '0'[\s\S]+options: \['0', '1', '2'\]/);
  assert.ok(workflow.includes('ROTATION: ${{ inputs.rotation }}'));
  assert.ok(workflow.includes('evaluate.cjs prompt "$ROTATION"'));
  assert.match(workflow, /run_claude:[\s\S]*?default: false/);
  assert.equal(workflow.match(/uses: anthropics\/claude-code-action@/g).length, 1);
});
