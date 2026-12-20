'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const yaml = require('js-yaml');

const PROJECT_ROOT = path.join(__dirname, '..');
const CODERABBIT_PATH = path.join(PROJECT_ROOT, '.coderabbit.yaml');
const OPERATOR_DOC_PATH = path.join(PROJECT_ROOT, 'docs', 'ops', 'coderabbit.md');
const SHIP_PIPELINE_PATH = path.join(PROJECT_ROOT, 'docs', 'ops', 'ship-pipeline.md');

const EXPECTED_SCHEMA_HEADER = '# yaml-language-server: $schema=https://coderabbit.ai/integrations/schema.v2.json';

// Verified against live https://coderabbit.ai/integrations/schema.v2.json (2026-12-19).
const V2_ALLOWED_TOP_LEVEL_KEYS = new Set([
  'language',
  'tone_instructions',
  'early_access',
  'enable_free_tier',
  'inheritance',
  'reviews',
  'chat',
  'knowledge_base',
  'code_generation',
  'issue_enrichment',
]);

const V2_ALLOWED_REVIEWS_KEYS = new Set([
  'profile',
  'auto_approvals',
  'merge_risk_instructions',
  'security_risk_instructions',
  'request_changes_workflow',
  'allow_author_approval',
  'high_level_summary',
  'high_level_summary_instructions',
  'high_level_summary_placeholder',
  'high_level_summary_in_walkthrough',
  'auto_title_placeholder',
  'auto_title_instructions',
  'review_status',
  'review_info',
  'review_details',
  'review_progress',
  'commit_status',
  'fail_commit_status',
  'collapse_walkthrough',
  'changed_files_summary',
  'sequence_diagrams',
  'estimate_code_review_effort',
  'assess_linked_issues',
  'related_issues',
  'related_prs',
  'suggested_labels',
  'labeling_instructions',
  'mutually_exclusive_groups',
  'auto_apply_labels',
  'suggested_reviewers',
  'auto_assign_reviewers',
  'auto_assign_reviewers_on_drafts',
  'suggested_reviewers_instructions',
  'in_progress_fortune',
  'poem',
  'enable_prompt_for_ai_agents',
  'path_filters',
  'path_instructions',
  'abort_on_close',
  'disable_cache',
  'slop_detection',
  'auto_review',
  'finishing_touches',
  'pre_merge_checks',
  'post_merge_actions',
  'tools',
]);

const V2_ALLOWED_AUTO_REVIEW_KEYS = new Set([
  'enabled',
  'description_keyword',
  'auto_incremental_review',
  'auto_pause_after_reviewed_commits',
  'ignore_title_keywords',
  'labels',
  'drafts',
  'base_branches',
  'ignore_usernames',
]);

const V2_ALLOWED_FINISHING_TOUCHES_KEYS = new Set([
  'docstrings',
  'unit_tests',
  'simplify',
  'autofix',
  'fix_ci',
  'resolve_merge_conflict',
  'custom',
]);

const V2_ALLOWED_PATH_INSTRUCTION_KEYS = new Set([
  'path',
  'instructions',
]);

const V2_ALLOWED_CHAT_KEYS = new Set([
  'art',
  'allow_non_org_members',
  'auto_reply',
  'integrations',
]);

const V2_ALLOWED_KNOWLEDGE_BASE_KEYS = new Set([
  'opt_out',
  'web_search',
  'code_guidelines',
  'learnings',
  'issues',
  'jira',
  'linear',
  'pull_requests',
  'mcp',
  'automatic_linking_mode',
  'automatic_repository_linking',
  'linked_repositories',
]);

const REQUIRED_PATH_EXCLUSIONS = [
  '!**/package-lock.json',
  '!CHANGELOG.md',
  '!.agents/skills/**',
  '!.changeset/**',
];

const REQUIRED_INSTRUCTION_PATHS = [
  '**/*.js',
  'skills/**',
  'tests/**',
  '.github/workflows/**',
  'public/**',
];

function isPlainObject(value) {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

function checkAllowedKeys(obj, allowed, scope, errors) {
  if (!isPlainObject(obj)) {
    errors.push(`${scope} must be a YAML mapping`);
    return false;
  }
  for (const key of Object.keys(obj)) {
    if (!allowed.has(key)) {
      errors.push(`Unsupported V2 schema key at ${scope}.${key}`);
    }
  }
  return true;
}

function validateCodeRabbitConfig(rawText) {
  const errors = [];
  const firstLine = String(rawText).split('\n')[0].trim();
  if (firstLine !== EXPECTED_SCHEMA_HEADER) {
    errors.push(`First line must declare V2 schema: ${EXPECTED_SCHEMA_HEADER}`);
  }

  let parsed;
  try {
    parsed = yaml.load(rawText);
  } catch (err) {
    errors.push(`Invalid YAML: ${err.message}`);
    return { ok: false, errors, parsed: null };
  }

  if (!checkAllowedKeys(parsed, V2_ALLOWED_TOP_LEVEL_KEYS, 'root', errors)) {
    return { ok: false, errors, parsed };
  }

  if (parsed.language !== 'en-US') {
    errors.push('language must be en-US');
  }

  const reviews = parsed.reviews;
  if (checkAllowedKeys(reviews, V2_ALLOWED_REVIEWS_KEYS, 'reviews', errors)) {
    if (reviews.profile !== 'chill') {
      errors.push('reviews.profile must be chill');
    }
    if (reviews.request_changes_workflow !== false) {
      errors.push('reviews.request_changes_workflow must be false');
    }
    if (reviews.high_level_summary !== false) {
      errors.push('reviews.high_level_summary must be false');
    }
    if (reviews.poem !== false || reviews.review_status !== false) {
      errors.push('reviews.poem and reviews.review_status must be false');
    }
    if (reviews.collapse_walkthrough !== true) {
      errors.push('reviews.collapse_walkthrough must be true');
    }
    if (reviews.sequence_diagrams !== false || reviews.changed_files_summary !== false) {
      errors.push('reviews.sequence_diagrams and reviews.changed_files_summary must be false');
    }
    if (reviews.auto_approvals !== undefined) {
      errors.push('reviews.auto_approvals is forbidden (preserves independent review)');
    }
    if (reviews.pre_merge_checks !== undefined) {
      errors.push('reviews.pre_merge_checks is forbidden (avoids custom-check wait noise)');
    }

    const autoReview = reviews.auto_review;
    if (checkAllowedKeys(autoReview, V2_ALLOWED_AUTO_REVIEW_KEYS, 'reviews.auto_review', errors)) {
      if (autoReview.enabled !== true) {
        errors.push('reviews.auto_review.enabled must be true');
      }
      if (autoReview.auto_incremental_review !== true) {
        errors.push('reviews.auto_review.auto_incremental_review must be true');
      }
      if (!Number.isInteger(autoReview.auto_pause_after_reviewed_commits) || autoReview.auto_pause_after_reviewed_commits !== 0) {
        errors.push('reviews.auto_review.auto_pause_after_reviewed_commits must be integer 0');
      }
      if (autoReview.drafts !== false) {
        errors.push('reviews.auto_review.drafts must be false');
      }
      if (!Array.isArray(autoReview.base_branches) || !autoReview.base_branches.includes('main')) {
        errors.push('reviews.auto_review.base_branches must include main');
      }
      if (!Array.isArray(autoReview.ignore_title_keywords) || !autoReview.ignore_title_keywords.includes('chore(release)')) {
        errors.push('reviews.auto_review.ignore_title_keywords must include chore(release)');
      }
    }

    const finishingTouches = reviews.finishing_touches;
    if (checkAllowedKeys(finishingTouches, V2_ALLOWED_FINISHING_TOUCHES_KEYS, 'reviews.finishing_touches', errors)) {
      const autofix = finishingTouches.autofix;
      if (checkAllowedKeys(autofix, new Set(['enabled']), 'reviews.finishing_touches.autofix', errors)) {
        if (autofix.enabled !== true) {
          errors.push('reviews.finishing_touches.autofix.enabled must be true (one-off Fix comments)');
        }
      }
    }

    const pathFilters = Array.isArray(reviews.path_filters) ? reviews.path_filters : [];
    for (const requiredExclusion of REQUIRED_PATH_EXCLUSIONS) {
      if (!pathFilters.includes(requiredExclusion)) {
        errors.push(`reviews.path_filters missing exclusion ${requiredExclusion}`);
      }
    }

    if (!Array.isArray(reviews.path_instructions)) {
      errors.push('reviews.path_instructions must be a YAML sequence');
    } else {
      const coveredPaths = new Set();
      reviews.path_instructions.forEach((entry, index) => {
        const scope = `reviews.path_instructions[${index}]`;
        if (!checkAllowedKeys(entry, V2_ALLOWED_PATH_INSTRUCTION_KEYS, scope, errors)) {
          return;
        }
        if (typeof entry.path !== 'string' || entry.path.trim().length === 0) {
          errors.push(`${scope}.path must be a non-empty string`);
        } else {
          coveredPaths.add(entry.path);
        }
        if (typeof entry.instructions !== 'string' || entry.instructions.trim().length === 0) {
          errors.push(`${scope}.instructions must be a non-empty string`);
        }
      });
      for (const requiredPath of REQUIRED_INSTRUCTION_PATHS) {
        if (!coveredPaths.has(requiredPath)) {
          errors.push(`reviews.path_instructions missing rule for ${requiredPath}`);
        }
      }
    }
  }

  const chat = parsed.chat;
  if (checkAllowedKeys(chat, V2_ALLOWED_CHAT_KEYS, 'chat', errors)) {
    if (chat.auto_reply !== true) {
      errors.push('chat.auto_reply must be true');
    }
  }

  const kb = parsed.knowledge_base;
  if (checkAllowedKeys(kb, V2_ALLOWED_KNOWLEDGE_BASE_KEYS, 'knowledge_base', errors)) {
    if (kb.opt_out !== undefined) {
      errors.push('knowledge_base.opt_out is deprecated and must be omitted');
    }
    if (checkAllowedKeys(kb.learnings, new Set(['scope', 'approval_delay']), 'knowledge_base.learnings', errors)) {
      if (kb.learnings.scope !== 'local') {
        errors.push('knowledge_base.learnings.scope must be local');
      }
    }
    if (checkAllowedKeys(kb.issues, new Set(['scope']), 'knowledge_base.issues', errors)) {
      if (kb.issues.scope !== 'local') {
        errors.push('knowledge_base.issues.scope must be local');
      }
    }
    if (checkAllowedKeys(kb.pull_requests, new Set(['scope']), 'knowledge_base.pull_requests', errors)) {
      if (kb.pull_requests.scope !== 'local') {
        errors.push('knowledge_base.pull_requests.scope must be local');
      }
    }
  }

  return { ok: errors.length === 0, errors, parsed };
}

test('tracked .coderabbit.yaml passes V2 schema and hardening contract', () => {
  const raw = fs.readFileSync(CODERABBIT_PATH, 'utf8');
  const result = validateCodeRabbitConfig(raw);
  assert.equal(result.ok, true, result.errors.join('\n'));
  assert.equal(result.parsed.reviews.auto_review.auto_incremental_review, true);
  assert.equal(result.parsed.reviews.auto_review.auto_pause_after_reviewed_commits, 0);
  assert.equal(result.parsed.reviews.finishing_touches.autofix.enabled, true);
});

test('validator rejects V3 keys, non-zero or non-integer auto-pause, draft reviews, and auto-approvals', () => {
  const raw = fs.readFileSync(CODERABBIT_PATH, 'utf8');

  const withV3Key = raw.replace('auto_incremental_review: true', 'incremental_review: true');
  const v3Result = validateCodeRabbitConfig(withV3Key);
  assert.equal(v3Result.ok, false);
  assert.ok(v3Result.errors.some((e) => e.includes('reviews.auto_review.incremental_review')));

  for (const badPause of ['5', '"0"', '0.5', 'false']) {
    const mutated = raw.replace('auto_pause_after_reviewed_commits: 0', `auto_pause_after_reviewed_commits: ${badPause}`);
    const pauseResult = validateCodeRabbitConfig(mutated);
    assert.equal(pauseResult.ok, false, `expected failure for pause=${badPause}`);
    assert.ok(pauseResult.errors.some((e) => e.includes('auto_pause_after_reviewed_commits')));
  }

  const withDrafts = raw.replace('drafts: false', 'drafts: true');
  const draftsResult = validateCodeRabbitConfig(withDrafts);
  assert.equal(draftsResult.ok, false);
  assert.ok(draftsResult.errors.some((e) => e.includes('drafts')));

  for (const autoApprovalBlock of [
    '  auto_approvals:\n    enabled: true',
    '  auto_approvals: true',
    '  auto_approvals:\n    overrides: []',
  ]) {
    const mutated = raw.replace('  profile: chill', `  profile: chill\n${autoApprovalBlock}`);
    const approveResult = validateCodeRabbitConfig(mutated);
    assert.equal(approveResult.ok, false);
    assert.ok(approveResult.errors.some((e) => e.includes('auto_approvals')));
  }

  const withoutLockExclusion = raw.replace('    - "!**/package-lock.json"\n', '');
  const exclusionResult = validateCodeRabbitConfig(withoutLockExclusion);
  assert.equal(exclusionResult.ok, false);
  assert.ok(exclusionResult.errors.some((e) => e.includes('!**/package-lock.json')));
});

test('validator rejects schema header drift, invalid YAML, missing finishing_touches, unknown keys, and bad containers', () => {
  const raw = fs.readFileSync(CODERABBIT_PATH, 'utf8');

  const withV3Schema = raw.replace('schema.v2.json', 'schema.v3.json');
  const schemaResult = validateCodeRabbitConfig(withV3Schema);
  assert.equal(schemaResult.ok, false);
  assert.ok(schemaResult.errors.some((e) => e.includes('First line must declare V2 schema')));

  const invalidYaml = `${EXPECTED_SCHEMA_HEADER}\nreviews:\n  - [unclosed`;
  const yamlResult = validateCodeRabbitConfig(invalidYaml);
  assert.equal(yamlResult.ok, false);
  assert.ok(yamlResult.errors.some((e) => e.includes('Invalid YAML')));

  const withoutFinishingTouches = raw.replace(/  finishing_touches:\n    autofix:\n      enabled: true\n/, '');
  const missingFtResult = validateCodeRabbitConfig(withoutFinishingTouches);
  assert.equal(missingFtResult.ok, false);
  assert.ok(missingFtResult.errors.some((e) => e.includes('reviews.finishing_touches must be a YAML mapping')));

  const disabledAutofix = raw.replace('  finishing_touches:\n    autofix:\n      enabled: true', '  finishing_touches:\n    autofix:\n      enabled: false');
  const disabledResult = validateCodeRabbitConfig(disabledAutofix);
  assert.equal(disabledResult.ok, false);
  assert.ok(disabledResult.errors.some((e) => e.includes('reviews.finishing_touches.autofix.enabled')));

  const unknownRoot = `${raw}\nunknown_top_key: true\n`;
  assert.ok(validateCodeRabbitConfig(unknownRoot).errors.some((e) => e.includes('root.unknown_top_key')));

  const unknownReviews = raw.replace('  profile: chill', '  profile: chill\n  ongoing_autofix: true');
  assert.ok(validateCodeRabbitConfig(unknownReviews).errors.some((e) => e.includes('reviews.ongoing_autofix')));

  const unknownFt = raw.replace('  finishing_touches:\n', '  finishing_touches:\n    bogus: true\n');
  assert.ok(validateCodeRabbitConfig(unknownFt).errors.some((e) => e.includes('reviews.finishing_touches.bogus')));

  const unknownAutofixKey = raw.replace('      enabled: true\n', '      enabled: true\n      mode: ongoing\n');
  assert.ok(validateCodeRabbitConfig(unknownAutofixKey).errors.some((e) => e.includes('reviews.finishing_touches.autofix.mode')));

  const badPathInstructionKey = raw.replace('      instructions: >-', '      instruction: >-');
  assert.ok(validateCodeRabbitConfig(badPathInstructionKey).errors.some((e) => e.includes('reviews.path_instructions[0].instruction')));

  const emptyPathInstruction = raw.replace(
    '    - path: "tests/**"\n      instructions: >-\n        Flag tests that would still pass if the code under test were broken,\n        weak mocks that bypass the real hook path, and any skipped or focused\n        test.',
    '    - path: "tests/**"\n      instructions: ""'
  );
  assert.ok(validateCodeRabbitConfig(emptyPathInstruction).errors.some((e) => e.includes('reviews.path_instructions[2].instructions')));

  const withPreMergeChecks = raw.replace('  profile: chill', '  profile: chill\n  pre_merge_checks:\n    title:\n      mode: warning');
  assert.ok(validateCodeRabbitConfig(withPreMergeChecks).errors.some((e) => e.includes('reviews.pre_merge_checks')));

  const emptyPathInstructions = raw.replace(/  path_instructions:[\s\S]*?(?=chat:)/, '  path_instructions: []\n');
  const emptyPathsResult = validateCodeRabbitConfig(emptyPathInstructions);
  assert.equal(emptyPathsResult.ok, false);
  assert.ok(emptyPathsResult.errors.some((e) => e.includes('skills/**')));
  assert.ok(emptyPathsResult.errors.some((e) => e.includes('public/**')));

  const unknownChatKey = raw.replace('chat:\n  auto_reply: true', 'chat:\n  auto_reply: true\n  unknown_chat_key: true');
  assert.ok(validateCodeRabbitConfig(unknownChatKey).errors.some((e) => e.includes('chat.unknown_chat_key')));

  const deprecatedOptOut = raw.replace('knowledge_base:\n', 'knowledge_base:\n  opt_out: false\n');
  assert.ok(validateCodeRabbitConfig(deprecatedOptOut).errors.some((e) => e.includes('knowledge_base.opt_out')));

  const globalLearnings = raw.replace('  learnings:\n    scope: local', '  learnings:\n    scope: global');
  assert.ok(validateCodeRabbitConfig(globalLearnings).errors.some((e) => e.includes('knowledge_base.learnings.scope')));

  const globalIssues = raw.replace('  issues:\n    scope: local', '  issues:\n    scope: global');
  assert.ok(validateCodeRabbitConfig(globalIssues).errors.some((e) => e.includes('knowledge_base.issues.scope')));

  const globalPullRequests = raw.replace('  pull_requests:\n    scope: local', '  pull_requests:\n    scope: global');
  assert.ok(validateCodeRabbitConfig(globalPullRequests).errors.some((e) => e.includes('knowledge_base.pull_requests.scope')));

  const missingKb = raw.replace(/knowledge_base:[\s\S]*$/, '');
  assert.ok(validateCodeRabbitConfig(missingKb).errors.some((e) => e.includes('knowledge_base must be a YAML mapping')));

  const unknownKbKey = raw.replace('knowledge_base:\n', 'knowledge_base:\n  unknown_kb_key: true\n');
  assert.ok(validateCodeRabbitConfig(unknownKbKey).errors.some((e) => e.includes('knowledge_base.unknown_kb_key')));

  const arrayContainer = `${EXPECTED_SCHEMA_HEADER}\nlanguage: en-US\nreviews: []\nchat:\n  auto_reply: true\nknowledge_base:\n  learnings:\n    scope: local\n  issues:\n    scope: local\n  pull_requests:\n    scope: local\n`;
  assert.ok(validateCodeRabbitConfig(arrayContainer).errors.some((e) => e.includes('reviews must be a YAML mapping')));
});

test('CodeRabbit operator guide documents boundaries, UI warnings, and zero-spend repair workflows without private billing IDs', () => {
  const doc = fs.readFileSync(OPERATOR_DOC_PATH, 'utf8');
  const shipDoc = fs.readFileSync(SHIP_PIPELINE_PATH, 'utf8');

  assert.match(doc, /auto_incremental_review/);
  assert.match(doc, /auto_pause_after_reviewed_commits/);
  assert.match(doc, /finishing_touches\.autofix\.enabled/);
  assert.match(doc, /path_instructions/);
  assert.match(doc, /knowledge_base/);
  assert.match(doc, /Fix comments/i);
  assert.match(doc, /PR Automations/i);
  assert.match(doc, /Team plan or higher/i);
  assert.match(doc, /Stale GitHub checkbox/i);
  assert.match(doc, /Verify needs a billing update/i);
  assert.match(doc, /No active GitHub Actions workflow in this repository repairs CodeRabbit review findings hands-off/i);
  assert.match(doc, /pr-stale-sweeper\.yml/);
  assert.match(doc, /self-healing-auto-fix\.yml/);
  assert.match(doc, /self-healing-monitor\.yml/);
  assert.match(doc, /disabled_manually/);
  assert.match(doc, /workflow_dispatch/);
  assert.match(doc, /optionalChecks/);
  assert.match(doc, /docs\/ops\/ship-pipeline\.md/);
  assert.doesNotMatch(doc, /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/i);
  assert.match(shipDoc, /docs\/ops\/coderabbit\.md/);
});
