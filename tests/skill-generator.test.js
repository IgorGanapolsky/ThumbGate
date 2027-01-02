// tests/skill-generator.test.js
'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');
const os = require('os');

const {
  generateSkills,
  generateSkillFromCluster,
  classifySignal,
  extractTags,
  parseFeedbackFile,
} = require('../scripts/skill-generator');

function makeTmpDir() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'thumbgate-skill-gen-test-'));
}

function appendJSONL(filePath, record) {
  const dir = path.dirname(filePath);
  if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });
  fs.appendFileSync(filePath, `${JSON.stringify(record)}\n`);
}

function readFeedbackLog(tmpDir) {
  return path.join(tmpDir, 'feedback-log.jsonl');
}

function makeNegativeEntry(tags, overrides = {}) {
  return {
    signal: 'down',
    context: 'Agent made an error',
    whatWentWrong: 'Skipped verification',
    whatToChange: 'Always verify before claiming done',
    tags,
    timestamp: new Date().toISOString(),
    ...overrides,
  };
}

function makePositiveEntry(tags, overrides = {}) {
  return {
    signal: 'up',
    context: 'Agent did the right thing',
    whatWorked: 'Ran tests before committing',
    tags,
    timestamp: new Date().toISOString(),
    ...overrides,
  };
}

// -- generateSkills with empty feedback log --

test('generateSkills: empty feedback log returns empty array', (t) => {
  const tmpDir = makeTmpDir();
  const logFile = readFeedbackLog(tmpDir);
  fs.mkdirSync(path.dirname(logFile), { recursive: true });
  fs.writeFileSync(logFile, '');
  process.env.THUMBGATE_FEEDBACK_DIR = tmpDir;
  t.after(() => {
    delete process.env.THUMBGATE_FEEDBACK_DIR;
    try { fs.rmSync(tmpDir, { recursive: true, force: true, maxRetries: 3, retryDelay: 100 }); } catch {}
  });

  const result = generateSkills({ feedbackDir: tmpDir });
  assert.ok(Array.isArray(result), 'result should be an array');
  assert.strictEqual(result.length, 0, 'empty log should produce no skills');
});

// -- generateSkills with fewer than 3 entries per cluster --

test('generateSkills: fewer than 3 entries per cluster returns empty array', (t) => {
  const tmpDir = makeTmpDir();
  const logFile = readFeedbackLog(tmpDir);
  process.env.THUMBGATE_FEEDBACK_DIR = tmpDir;
  t.after(() => {
    delete process.env.THUMBGATE_FEEDBACK_DIR;
    try { fs.rmSync(tmpDir, { recursive: true, force: true, maxRetries: 3, retryDelay: 100 }); } catch {}
  });

  // Only 2 negative entries with overlapping tags — below threshold
  appendJSONL(logFile, makeNegativeEntry(['testing', 'verification']));
  appendJSONL(logFile, makeNegativeEntry(['testing', 'verification']));

  const result = generateSkills({ feedbackDir: tmpDir });
  assert.ok(Array.isArray(result), 'result should be an array');
  assert.strictEqual(result.length, 0, 'clusters below threshold should produce no skills');
});

// -- generateSkills with 3+ negative entries sharing tags --

test('generateSkills: 3+ negative entries sharing tags generates skill file', (t) => {
  const tmpDir = makeTmpDir();
  const logFile = readFeedbackLog(tmpDir);
  process.env.THUMBGATE_FEEDBACK_DIR = tmpDir;
  t.after(() => {
    delete process.env.THUMBGATE_FEEDBACK_DIR;
    try { fs.rmSync(tmpDir, { recursive: true, force: true, maxRetries: 3, retryDelay: 100 }); } catch {}
  });

  appendJSONL(logFile, makeNegativeEntry(['testing', 'verification'], { whatWentWrong: 'Skipped tests' }));
  appendJSONL(logFile, makeNegativeEntry(['testing', 'verification'], { whatWentWrong: 'No test output' }));
  appendJSONL(logFile, makeNegativeEntry(['testing', 'verification'], { whatWentWrong: 'Tests not run' }));

  const result = generateSkills({ feedbackDir: tmpDir });
  assert.ok(result.length >= 1, 'should generate at least one skill');

  const generatedDir = path.join(tmpDir, 'generated-skills');
  assert.ok(fs.existsSync(generatedDir), 'generated-skills directory should exist');

  const files = fs.readdirSync(generatedDir).filter(f => f.endsWith('.md'));
  assert.ok(files.length >= 1, 'should write at least one SKILL.md file');
});

// -- Generated SKILL.md contains correct frontmatter --

test('generated SKILL.md contains correct frontmatter (name, description)', (t) => {
  const tmpDir = makeTmpDir();
  const logFile = readFeedbackLog(tmpDir);
  process.env.THUMBGATE_FEEDBACK_DIR = tmpDir;
  t.after(() => {
    delete process.env.THUMBGATE_FEEDBACK_DIR;
    try { fs.rmSync(tmpDir, { recursive: true, force: true, maxRetries: 3, retryDelay: 100 }); } catch {}
  });

  appendJSONL(logFile, makeNegativeEntry(['testing', 'verification']));
  appendJSONL(logFile, makeNegativeEntry(['testing', 'verification']));
  appendJSONL(logFile, makeNegativeEntry(['testing', 'verification']));

  const result = generateSkills({ feedbackDir: tmpDir });
  assert.ok(result.length >= 1, 'should generate at least one skill');

  const generatedDir = path.join(tmpDir, 'generated-skills');
  const files = fs.readdirSync(generatedDir).filter(f => f.endsWith('.md'));
  const content = fs.readFileSync(path.join(generatedDir, files[0]), 'utf8');

  assert.match(content, /^---/m, 'should start with frontmatter delimiter');
  assert.match(content, /name:/i, 'frontmatter should contain name');
  assert.match(content, /description:/i, 'frontmatter should contain description');
});

// -- Generated SKILL.md contains DO rules from positive feedback --

test('generated SKILL.md contains DO rules from positive feedback', (t) => {
  const tmpDir = makeTmpDir();
  const logFile = readFeedbackLog(tmpDir);
  process.env.THUMBGATE_FEEDBACK_DIR = tmpDir;
  t.after(() => {
    delete process.env.THUMBGATE_FEEDBACK_DIR;
    try { fs.rmSync(tmpDir, { recursive: true, force: true, maxRetries: 3, retryDelay: 100 }); } catch {}
  });

  // 3 negative to meet threshold
  appendJSONL(logFile, makeNegativeEntry(['testing', 'verification']));
  appendJSONL(logFile, makeNegativeEntry(['testing', 'verification']));
  appendJSONL(logFile, makeNegativeEntry(['testing', 'verification']));
  // Positive entries with same tags to generate DO rules
  appendJSONL(logFile, makePositiveEntry(['testing', 'verification'], { whatWorked: 'Ran full test suite before commit' }));
  appendJSONL(logFile, makePositiveEntry(['testing', 'verification'], { whatWorked: 'Included test output as evidence' }));

  const result = generateSkills({ feedbackDir: tmpDir });
  assert.ok(result.length >= 1, 'should generate at least one skill');

  const generatedDir = path.join(tmpDir, 'generated-skills');
  const files = fs.readdirSync(generatedDir).filter(f => f.endsWith('.md'));
  const content = fs.readFileSync(path.join(generatedDir, files[0]), 'utf8');

  assert.match(content, /DO/i, 'should contain DO rules section');
});

// -- Generated SKILL.md contains INSTEAD rules from negative patterns --

test('generated SKILL.md contains INSTEAD rules from negative patterns', (t) => {
  const tmpDir = makeTmpDir();
  const logFile = readFeedbackLog(tmpDir);
  process.env.THUMBGATE_FEEDBACK_DIR = tmpDir;
  t.after(() => {
    delete process.env.THUMBGATE_FEEDBACK_DIR;
    try { fs.rmSync(tmpDir, { recursive: true, force: true, maxRetries: 3, retryDelay: 100 }); } catch {}
  });

  appendJSONL(logFile, makeNegativeEntry(['testing', 'verification'], { whatToChange: 'Run tests before claiming done' }));
  appendJSONL(logFile, makeNegativeEntry(['testing', 'verification'], { whatToChange: 'Show test output as proof' }));
  appendJSONL(logFile, makeNegativeEntry(['testing', 'verification'], { whatToChange: 'Never skip test step' }));

  const result = generateSkills({ feedbackDir: tmpDir });
  assert.ok(result.length >= 1, 'should generate at least one skill');

  const generatedDir = path.join(tmpDir, 'generated-skills');
  const files = fs.readdirSync(generatedDir).filter(f => f.endsWith('.md'));
  const content = fs.readFileSync(path.join(generatedDir, files[0]), 'utf8');

  assert.match(content, /INSTEAD/i, 'should contain INSTEAD rules section');
});

// -- Generated SKILL.md contains evidence section with counts --

test('generated SKILL.md contains evidence section with counts', (t) => {
  const tmpDir = makeTmpDir();
  const logFile = readFeedbackLog(tmpDir);
  process.env.THUMBGATE_FEEDBACK_DIR = tmpDir;
  t.after(() => {
    delete process.env.THUMBGATE_FEEDBACK_DIR;
    try { fs.rmSync(tmpDir, { recursive: true, force: true, maxRetries: 3, retryDelay: 100 }); } catch {}
  });

  appendJSONL(logFile, makeNegativeEntry(['testing', 'verification']));
  appendJSONL(logFile, makeNegativeEntry(['testing', 'verification']));
  appendJSONL(logFile, makeNegativeEntry(['testing', 'verification']));
  appendJSONL(logFile, makeNegativeEntry(['testing', 'verification']));

  const result = generateSkills({ feedbackDir: tmpDir });
  assert.ok(result.length >= 1, 'should generate at least one skill');

  const generatedDir = path.join(tmpDir, 'generated-skills');
  const files = fs.readdirSync(generatedDir).filter(f => f.endsWith('.md'));
  const content = fs.readFileSync(path.join(generatedDir, files[0]), 'utf8');

  assert.match(content, /evidence/i, 'should contain evidence section');
  // Should reference the count of entries in the cluster
  assert.match(content, /[34]/, 'should contain the entry count');
});

// -- Multiple clusters generate multiple skill files --

test('multiple clusters generate multiple skill files', (t) => {
  const tmpDir = makeTmpDir();
  const logFile = readFeedbackLog(tmpDir);
  process.env.THUMBGATE_FEEDBACK_DIR = tmpDir;
  t.after(() => {
    delete process.env.THUMBGATE_FEEDBACK_DIR;
    try { fs.rmSync(tmpDir, { recursive: true, force: true, maxRetries: 3, retryDelay: 100 }); } catch {}
  });

  // Cluster 1: testing/verification
  appendJSONL(logFile, makeNegativeEntry(['testing', 'verification']));
  appendJSONL(logFile, makeNegativeEntry(['testing', 'verification']));
  appendJSONL(logFile, makeNegativeEntry(['testing', 'verification']));

  // Cluster 2: security/secrets (distinct tag set)
  appendJSONL(logFile, makeNegativeEntry(['security', 'secrets'], { whatWentWrong: 'Committed .env file' }));
  appendJSONL(logFile, makeNegativeEntry(['security', 'secrets'], { whatWentWrong: 'Leaked API key' }));
  appendJSONL(logFile, makeNegativeEntry(['security', 'secrets'], { whatWentWrong: 'Hardcoded credentials' }));

  const result = generateSkills({ feedbackDir: tmpDir });
  assert.ok(result.length >= 2, `should generate at least 2 skills, got ${result.length}`);

  const generatedDir = path.join(tmpDir, 'generated-skills');
  const files = fs.readdirSync(generatedDir).filter(f => f.endsWith('.md'));
  assert.ok(files.length >= 2, `should write at least 2 SKILL.md files, got ${files.length}`);
});

// -- Skill files written to generated-skills/ directory --

test('skill files are written to generated-skills/ directory', (t) => {
  const tmpDir = makeTmpDir();
  const logFile = readFeedbackLog(tmpDir);
  process.env.THUMBGATE_FEEDBACK_DIR = tmpDir;
  t.after(() => {
    delete process.env.THUMBGATE_FEEDBACK_DIR;
    try { fs.rmSync(tmpDir, { recursive: true, force: true, maxRetries: 3, retryDelay: 100 }); } catch {}
  });

  appendJSONL(logFile, makeNegativeEntry(['git', 'workflow']));
  appendJSONL(logFile, makeNegativeEntry(['git', 'workflow']));
  appendJSONL(logFile, makeNegativeEntry(['git', 'workflow']));

  const result = generateSkills({ feedbackDir: tmpDir });
  assert.ok(result.length >= 1, 'should generate at least one skill');

  const generatedDir = path.join(tmpDir, 'generated-skills');
  assert.ok(fs.existsSync(generatedDir), 'generated-skills/ directory should exist');

  const files = fs.readdirSync(generatedDir);
  for (const file of files) {
    const fullPath = path.join(generatedDir, file);
    assert.ok(fullPath.startsWith(generatedDir), 'all output files should be inside generated-skills/');
    assert.ok(file.endsWith('.md'), `skill file should be .md, got: ${file}`);
    const stat = fs.statSync(fullPath);
    assert.ok(stat.size > 0, `skill file ${file} should not be empty`);
  }
});

// -- generateSkillFromCluster: produces valid markdown from a cluster object --

test('generateSkillFromCluster: produces valid SKILL.md content from cluster', () => {
  const cluster = {
    tags: ['testing', 'verification'],
    entries: [
      makeNegativeEntry(['testing', 'verification'], { whatWentWrong: 'Skipped tests', whatToChange: 'Run tests first' }),
      makeNegativeEntry(['testing', 'verification'], { whatWentWrong: 'No output', whatToChange: 'Show evidence' }),
      makeNegativeEntry(['testing', 'verification'], { whatWentWrong: 'Claimed done early', whatToChange: 'Verify before claiming' }),
    ],
    positiveEntries: [
      makePositiveEntry(['testing', 'verification'], { whatWorked: 'Ran full test suite' }),
    ],
  };

  const content = generateSkillFromCluster(cluster);
  assert.strictEqual(typeof content, 'string', 'should return a string');
  assert.ok(content.length > 0, 'should not be empty');
  assert.match(content, /^---/m, 'should contain frontmatter');
  assert.match(content, /name:/i, 'should have name in frontmatter');
  assert.match(content, /description:/i, 'should have description in frontmatter');
  assert.match(content, /DO/i, 'should have DO rules');
  assert.match(content, /INSTEAD/i, 'should have INSTEAD rules');
});

test('generateSkillFromCluster: no positive entries gives "No positive patterns" DO rule', () => {
  const cluster = {
    tags: ['security', 'secrets'],
    entries: [
      makeNegativeEntry(['security', 'secrets'], { whatWentWrong: 'Leaked key', whatToChange: 'Scan before commit' }),
      makeNegativeEntry(['security', 'secrets'], { whatWentWrong: 'Hard-coded token', whatToChange: 'Use env vars' }),
      makeNegativeEntry(['security', 'secrets'], { whatWentWrong: 'Secret in PR', whatToChange: 'Add git hooks' }),
    ],
    positiveEntries: [],
  };

  const content = generateSkillFromCluster(cluster);
  assert.match(content, /No positive patterns recorded/, 'should show no positive patterns message');
  assert.match(content, /INSTEAD/i, 'should still have INSTEAD rules');
});

// -- classifySignal branch coverage --

test('classifySignal: "down" returns "negative"', () => {
  assert.strictEqual(classifySignal({ signal: 'down' }), 'negative');
});

test('classifySignal: "up" returns "positive"', () => {
  assert.strictEqual(classifySignal({ signal: 'up' }), 'positive');
});

test('classifySignal: "thumbs_down" returns "negative"', () => {
  assert.strictEqual(classifySignal({ signal: 'thumbs_down' }), 'negative');
});

test('classifySignal: "thumbs_up" returns "positive"', () => {
  assert.strictEqual(classifySignal({ signal: 'thumbs_up' }), 'positive');
});

test('classifySignal: unknown signal returns null', () => {
  assert.strictEqual(classifySignal({ signal: 'neutral' }), null);
});

test('classifySignal: missing signal returns null', () => {
  assert.strictEqual(classifySignal({}), null);
});

test('classifySignal: uses feedback field as fallback', () => {
  assert.strictEqual(classifySignal({ feedback: 'positive' }), 'positive');
});

// -- extractTags branch coverage --

test('extractTags: basic tags array', () => {
  const tags = extractTags({ tags: ['Testing', 'Security'] });
  assert.deepStrictEqual(tags, ['testing', 'security']);
});

test('extractTags: includes richContext.domain', () => {
  const tags = extractTags({ tags: ['testing'], richContext: { domain: 'Performance' } });
  assert.ok(tags.includes('testing'));
  assert.ok(tags.includes('performance'));
});

test('extractTags: includes task_category', () => {
  const tags = extractTags({ tags: [], task_category: 'Deployment' });
  assert.ok(tags.includes('deployment'));
});

test('extractTags: includes category field', () => {
  const tags = extractTags({ tags: [], category: 'error' });
  assert.ok(tags.includes('error'));
});

test('extractTags: skips null/non-string tags', () => {
  const tags = extractTags({ tags: [null, 123, 'valid'] });
  assert.deepStrictEqual(tags, ['valid']);
});

test('extractTags: empty entry returns empty array', () => {
  const tags = extractTags({});
  assert.deepStrictEqual(tags, []);
});

// -- parseFeedbackFile branch coverage --

test('parseFeedbackFile: non-existent file returns empty array', () => {
  const result = parseFeedbackFile('/tmp/nonexistent-' + Date.now() + '.jsonl');
  assert.deepStrictEqual(result, []);
});

test('parseFeedbackFile: file with malformed lines skips them', (t) => {
  const tmpDir = makeTmpDir();
  const tmpFile = path.join(tmpDir, 'test.jsonl');
  t.after(() => { try { fs.rmSync(tmpDir, { recursive: true, force: true }); } catch {} });

  fs.writeFileSync(tmpFile, '{"valid": true}\nnot json\n{"also": "valid"}\n');
  const result = parseFeedbackFile(tmpFile);
  assert.strictEqual(result.length, 2, 'should skip malformed lines');
});

// -- FrontierMemory 1.0: "Use when" descriptions and incidental-detail generalizing --

test('skill description uses imperative "Use when" phrasing', () => {
  const { buildSkillDescription } = require('../scripts/skill-generator');
  assert.match(buildSkillDescription(['git', 'testing'], 3), /^Use when starting a task involving git or testing, before acting\. Applies 3 past corrections/);
  assert.match(buildSkillDescription(['deploy'], 1), /^Use when starting a task involving deploy, .*1 past correction so/);
  assert.match(buildSkillDescription([], 2), /^Use when starting any task/);
});

test('generated SKILL.md description starts with "Use when"', () => {
  const content = generateSkillFromCluster({
    tags: ['git'],
    entries: [{ whatWentWrong: 'Force-pushed main at 2026-12-01T10:00:00Z' }],
    approvalRate: '0%',
    doRules: [],
  });
  assert.match(content, /^description: Use when /m);
  assert.doesNotMatch(content, /Prevention rules for/);
});

test('generalizeIncidentalDetails strips details that never recur', () => {
  const { generalizeIncidentalDetails } = require('../scripts/skill-generator');
  const out = generalizeIncidentalDetails(
    'Commit 5e910dd3 broke src/app.js:42 on 2026-12-03 when the 4.2 MB bundle hit port 3333 (pid 9911), id 123e4567-e89b-12d3-a456-426614174000',
  );
  assert.equal(
    out,
    'Commit <hash> broke src/app.js:<line> on <date> when the <size> bundle hit port <n> (pid <n>), id <id>',
  );
  assert.equal(generalizeIncidentalDetails('Never force-push main'), 'Never force-push main');
  assert.equal(generalizeIncidentalDetails('added a decade of tests'), 'added a decade of tests');
});

test('INSTEAD rules that differ only in incidental details collapse to one', () => {
  const content = generateSkillFromCluster({
    tags: ['git'],
    entries: [
      { whatWentWrong: 'Pushed commit abc1234f without running the full test suite' },
      { whatWentWrong: 'Pushed commit 9f8e7d6c without running the full test suite' },
    ],
    approvalRate: '0%',
    doRules: [],
  });
  const nevers = content.split('\n').filter((l) => l.startsWith('- NEVER:'));
  assert.equal(nevers.length, 1);
  assert.match(nevers[0], /commit <hash> without/);
});

test('generated description frontmatter is a valid YAML scalar', () => {
  const plain = generateSkillFromCluster({ tags: ['git'], entries: [{ whatWentWrong: 'Force-pushed main again' }], approvalRate: '0%', doRules: [] });
  const line = plain.split('\n').find((l) => l.startsWith('description: '));
  assert.doesNotMatch(line.slice('description: '.length), /: /, 'plain description must not contain ": "');
  const tricky = generateSkillFromCluster({ tags: ['ns: odd', '#hash'], entries: [{ whatWentWrong: 'Something went wrong here' }], approvalRate: '0%', doRules: [] });
  const tline = tricky.split('\n').find((l) => l.startsWith('description: '));
  const value = tline.slice('description: '.length);
  assert.ok(value.startsWith('"'), 'description with ": " must be quoted');
  assert.match(JSON.parse(value), /^Use when starting a task involving ns: odd or #hash/);
});

test('2027 provenance, capability-vs-preference separation, GEP ledger, and frozen eval gate', (t) => {
  const {
    extractSourceCaseIds,
    classifySkillKind,
    evaluateSkillCandidate,
  } = require('../scripts/skill-generator');

  const tmpDir = makeTmpDir();
  const logFile = readFeedbackLog(tmpDir);
  t.after(() => {
    try { fs.rmSync(tmpDir, { recursive: true, force: true, maxRetries: 3, retryDelay: 100 }); } catch {}
  });

  // Durable preference cluster with explicit EverOS source_case_ids
  appendJSONL(logFile, makeNegativeEntry(['deploy', 'production'], { id: 'fb_case_101', whatWentWrong: 'Deployed to production without approval' }));
  appendJSONL(logFile, makeNegativeEntry(['deploy', 'production'], { id: 'fb_case_102', whatWentWrong: 'Skipped production guardrail review' }));
  appendJSONL(logFile, makeNegativeEntry(['deploy', 'production'], { id: 'fb_case_103', whatWentWrong: 'Merged branch without verification' }));

  // Temporary capability patch cluster (parser/syntax workaround)
  appendJSONL(logFile, makeNegativeEntry(['cli', 'parser'], { id: 'fb_cap_201', whatWentWrong: 'CLI flag syntax fallback needed for regex escape' }));
  appendJSONL(logFile, makeNegativeEntry(['cli', 'parser'], { id: 'fb_cap_202', whatWentWrong: 'Retry workaround for parser encoding format' }));
  appendJSONL(logFile, makeNegativeEntry(['cli', 'parser'], { id: 'fb_cap_203', whatWentWrong: 'Parser syntax flag truncated output' }));

  const results = generateSkills({ feedbackDir: tmpDir, minOccurrences: 3 });
  assert.equal(results.length, 2);

  const byName = Object.fromEntries(results.map((r) => [r.skillName, r]));
  const deploySkill = Object.values(byName).find((r) => r.sourceCaseIds.includes('fb_case_101'));
  const parserSkill = Object.values(byName).find((r) => r.sourceCaseIds.includes('fb_cap_201'));
  assert.ok(deploySkill && parserSkill);
  assert.equal(deploySkill.skillKind, 'preference');
  assert.equal(parserSkill.skillKind, 'capability');
  assert.deepEqual(deploySkill.sourceCaseIds, ['fb_case_101', 'fb_case_102', 'fb_case_103']);

  const deployMd = fs.readFileSync(deploySkill.filePath, 'utf8');
  assert.match(deployMd, /^skill_kind: preference$/m);
  assert.match(deployMd, /^source_case_ids: \[fb_case_101, fb_case_102, fb_case_103\]$/m);

  // Verify GEP ledger files (genes.json, capsules.json, events.jsonl)
  const genes = JSON.parse(fs.readFileSync(path.join(tmpDir, 'gep', 'genes.json'), 'utf8'));
  const capsules = JSON.parse(fs.readFileSync(path.join(tmpDir, 'gep', 'capsules.json'), 'utf8'));
  const events = fs.readFileSync(path.join(tmpDir, 'gep', 'events.jsonl'), 'utf8').trim().split('\n').map((l) => JSON.parse(l));
  assert.equal(genes.schema, 'gep.genes/1');
  assert.equal(genes.minOccurrences, 3);
  assert.equal(capsules.capsules[deploySkill.skillName].evalPassed, true);
  assert.equal(capsules.capsules[parserSkill.skillName].skillKind, 'capability');
  assert.equal(events.filter((e) => e.event === 'skill_promoted').length, 2);

  // Deterministic fallback IDs when entries lack explicit id
  const synthIds = extractSourceCaseIds([{ signal: 'down', whatWentWrong: 'No ID case' }]);
  assert.match(synthIds[0], /^case_[0-9a-f]{12}$/);
  assert.equal(classifySkillKind({ tags: ['parser', 'cli'], entries: [{ whatWentWrong: 'regex syntax workaround flag' }] }), 'capability');

  // Frozen eval gate blocks secret leakage & oversized skill promotion
  const fakeToken = `${'ghp'}_${'a'.repeat(36)}`;
  const secretGate = evaluateSkillCandidate({
    skillName: 'leaked',
    skillContent: `---\nname: leaked\ndescription: Use when testing\nskill_kind: preference\nsource_case_ids: [c1]\n---\n${fakeToken}\n`,
    evidenceCount: 3,
    minOccurrences: 3,
    sourceCaseIds: ['c1'],
  });
  assert.equal(secretGate.passed, false);
  assert.ok(secretGate.failures.includes('secret_match:github_token'));

  const blockedDir = makeTmpDir();
  t.after(() => {
    try { fs.rmSync(blockedDir, { recursive: true, force: true, maxRetries: 3, retryDelay: 100 }); } catch {}
  });
  const blockedLog = readFeedbackLog(blockedDir);
  appendJSONL(blockedLog, makeNegativeEntry(['auth', 'token'], { id: 'sec_1', whatWentWrong: `Leaked ${fakeToken}` }));
  appendJSONL(blockedLog, makeNegativeEntry(['auth', 'token'], { id: 'sec_2', whatWentWrong: `Leaked ${fakeToken}` }));
  appendJSONL(blockedLog, makeNegativeEntry(['auth', 'token'], { id: 'sec_3', whatWentWrong: `Leaked ${fakeToken}` }));
  const blockedRes = generateSkills({ feedbackDir: blockedDir, minOccurrences: 3 });
  assert.equal(blockedRes.length, 0, 'frozen eval gate must block promoting a skill containing a raw token');
  const blockedEvents = fs.readFileSync(path.join(blockedDir, 'gep', 'events.jsonl'), 'utf8').trim().split('\n').map((l) => JSON.parse(l));
  assert.equal(blockedEvents[0].event, 'skill_promotion_blocked');
  assert.ok(blockedEvents[0].failures.includes('secret_match:github_token'));
});
