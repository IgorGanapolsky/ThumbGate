#!/usr/bin/env node
'use strict';

const SUPPORTED_AGENTS = Object.freeze(['claude', 'codex', 'linear', 'pi', 'opencode']);
const RISK_LEVELS = Object.freeze({ LOW: 1, TYPICAL: 2, HIGH: 3, VERY_HIGH: 4 });

const ALLOWED_ON_BEHALF_KEYS = new Set(['plugin', 'agent', 'model']);
const ALLOWED_RISK_KEYS = new Set(['plugin', 'level', 'override', 'sha', 'explanations', 'areas']);
const ALLOWED_AREA_KEYS = new Set(['name', 'level', 'explanation']);

const SHA_40_RE = /^[0-9a-fA-F]{40}$/;
const MAX_EXPLANATIONS = 8;
const MAX_AREAS = 8;
const MAX_AREA_NAME = 60;
const MAX_TEXT_LEN = 200;
const MAX_AGENT_LEN = 60;

function assertPlainObject(value, label) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    throw new TypeError(`${label} must be a plain object`);
  }
}

function assertAllowedKeys(obj, allowed, label) {
  for (const key of Object.keys(obj)) {
    if (!allowed.has(key)) {
      throw new Error(`${label} contains unsupported field "${key}"`);
    }
  }
}

function validateLevel(level, label) {
  if (!Number.isInteger(level) || level < 1 || level > 4) {
    throw new RangeError(`${label} must be an integer between 1 and 4`);
  }
  return level;
}

function validateTrimmedText(value, maxLen, label, { singleLine = false } = {}) {
  if (typeof value !== 'string') {
    throw new TypeError(`${label} must be a string`);
  }
  const trimmed = value.trim();
  if (!trimmed) {
    throw new Error(`${label} must be non-empty`);
  }
  if (singleLine && /[\r\n]/.test(trimmed)) {
    throw new Error(`${label} must be a single line`);
  }
  if (/[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]/.test(trimmed)) {
    throw new Error(`${label} must not contain control characters`);
  }
  if (trimmed.length > maxLen) {
    throw new RangeError(`${label} must be at most ${maxLen} characters`);
  }
  return trimmed;
}

function truncateText(value, maxLen) {
  const clean = String(value || '').replace(/[\r\n]+/g, ' ').replace(/\s+/g, ' ').trim();
  if (clean.length <= maxLen) return clean;
  return `${clean.slice(0, Math.max(1, maxLen - 3)).trimEnd()}...`;
}

function buildOnBehalfOfPlugin(input) {
  assertPlainObject(input, 'onBehalfOf');
  assertAllowedKeys(input, ALLOWED_ON_BEHALF_KEYS, 'onBehalfOf');
  if (input.plugin !== undefined && input.plugin !== 'onBehalfOf') {
    throw new Error('onBehalfOf plugin name must be "onBehalfOf"');
  }
  const agent = validateTrimmedText(input.agent, MAX_AGENT_LEN, 'onBehalfOf.agent', { singleLine: true });
  const out = { plugin: 'onBehalfOf', agent };
  if (input.model !== undefined) {
    out.model = validateTrimmedText(input.model, MAX_TEXT_LEN, 'onBehalfOf.model', { singleLine: true });
  }
  return out;
}

function buildRiskArea(input, index) {
  const label = `riskScore.areas[${index}]`;
  assertPlainObject(input, label);
  assertAllowedKeys(input, ALLOWED_AREA_KEYS, label);
  const name = validateTrimmedText(input.name, MAX_AREA_NAME, `${label}.name`, { singleLine: true });
  const level = validateLevel(input.level, `${label}.level`);
  const area = { name, level };
  if (input.explanation !== undefined) {
    area.explanation = validateTrimmedText(input.explanation, MAX_TEXT_LEN, `${label}.explanation`);
  }
  return area;
}

function buildRiskScorePlugin(input) {
  assertPlainObject(input, 'riskScore');
  assertAllowedKeys(input, ALLOWED_RISK_KEYS, 'riskScore');
  if (input.plugin !== undefined && input.plugin !== 'riskScore') {
    throw new Error('riskScore plugin name must be "riskScore"');
  }
  const out = {
    plugin: 'riskScore',
    level: validateLevel(input.level, 'riskScore.level'),
  };
  if (input.sha !== undefined) {
    if (typeof input.sha !== 'string' || !SHA_40_RE.test(input.sha.trim())) {
      throw new Error('riskScore.sha must be a 40-character hexadecimal SHA');
    }
    out.sha = input.sha.trim().toLowerCase();
  }
  if (input.override !== undefined) {
    if (typeof input.override !== 'boolean') {
      throw new TypeError('riskScore.override must be a boolean');
    }
    out.override = input.override;
  }
  if (input.explanations !== undefined) {
    if (!Array.isArray(input.explanations) || input.explanations.length === 0 || input.explanations.length > MAX_EXPLANATIONS) {
      throw new RangeError(`riskScore.explanations must contain 1 to ${MAX_EXPLANATIONS} entries`);
    }
    out.explanations = input.explanations.map((item, idx) =>
      validateTrimmedText(item, MAX_TEXT_LEN, `riskScore.explanations[${idx}]`)
    );
  }
  if (input.areas !== undefined) {
    if (!Array.isArray(input.areas) || input.areas.length === 0 || input.areas.length > MAX_AREAS) {
      throw new RangeError(`riskScore.areas must contain 1 to ${MAX_AREAS} entries`);
    }
    out.areas = input.areas.map((area, idx) => buildRiskArea(area, idx));
  }
  return out;
}

function validatePlugin(plugin, index) {
  assertPlainObject(plugin, `plugins[${index}]`);
  if (plugin.plugin === 'riskScore') return buildRiskScorePlugin(plugin);
  if (plugin.plugin === 'onBehalfOf') return buildOnBehalfOfPlugin(plugin);
  throw new Error(`Unsupported Linear extension plugin "${String(plugin.plugin)}"`);
}

function buildLinearExtensionEnvelope({ plugins, visible } = {}) {
  if (!Array.isArray(plugins) || plugins.length === 0) {
    throw new Error('plugins must be a non-empty array');
  }
  const envelope = { version: 1 };
  if (visible !== undefined) {
    if (typeof visible !== 'boolean') {
      throw new TypeError('visible must be a boolean');
    }
    envelope.visible = visible;
  }
  envelope.plugins = plugins.map((plugin, idx) => validatePlugin(plugin, idx));
  return envelope;
}

function escapeHtmlCommentTokens(jsonText) {
  return jsonText
    .replace(/-->/g, '--\\u003e')
    .replace(/<!--/g, '\\u003c!--');
}

function formatLinearExtensionComment(options) {
  const envelope = buildLinearExtensionEnvelope(options);
  const safeJson = escapeHtmlCommentTokens(JSON.stringify(envelope));
  return `<!-- linear:extension ${safeJson} -->`;
}

function parseLinearExtensionComments(markdown) {
  const text = String(markdown || '');
  const prefix = '<!-- linear:extension';
  const results = [];
  let cursor = 0;

  while (cursor < text.length) {
    const start = text.indexOf(prefix, cursor);
    if (start === -1) break;
    const bodyStart = start + prefix.length;
    const nextChar = text[bodyStart];
    if (nextChar && !/[\s{]/.test(nextChar)) {
      cursor = bodyStart;
      continue;
    }
    const end = text.indexOf('-->', bodyStart);
    if (end === -1) break;
    const raw = text.slice(bodyStart, end).trim();
    cursor = end + 3;
    if (!raw) continue;
    try {
      const parsed = JSON.parse(raw);
      if (parsed && parsed.version === 1 && Array.isArray(parsed.plugins)) {
        results.push(parsed);
      }
    } catch {
      // Ignore malformed extension comments.
    }
  }
  return results;
}

function riskScoreFromThumbGateAudit(report = {}, options = {}) {
  assertPlainObject(report, 'report');
  const hasBlocked = typeof report.blockedActions === 'number' && Number.isFinite(report.blockedActions);
  const hasHighFindings = typeof report.highFindings === 'number' && Number.isFinite(report.highFindings);
  const auditKnown = hasBlocked && hasHighFindings;
  const blockedActions = hasBlocked ? report.blockedActions : null;
  const highFindings = hasHighFindings ? report.highFindings : null;
  const prLines = Number(report.prLines || 0);
  const areas = [];
  const explanations = [];

  if (report.gateLogicTouched || report.secretExfilRisk || report.billingTouched || report.workflowTouched) {
    const triggers = [];
    if (report.gateLogicTouched) triggers.push('gate/hook logic');
    if (report.secretExfilRisk) triggers.push('secret-egress controls');
    if (report.billingTouched) triggers.push('billing/checkout');
    if (report.workflowTouched) triggers.push('CI workflow');
    areas.push({
      name: 'Security Surface',
      level: RISK_LEVELS.VERY_HIGH,
      explanation: truncateText(`Touches sensitive paths: ${triggers.join(', ')}`, MAX_TEXT_LEN),
    });
    explanations.push(truncateText(`High-sensitivity paths touched (${triggers.join(', ')})`, MAX_TEXT_LEN));
  }

  if ((hasBlocked && blockedActions > 0) || (hasHighFindings && highFindings > 0)) {
    const level = (hasHighFindings && highFindings > 0) ? RISK_LEVELS.VERY_HIGH : RISK_LEVELS.HIGH;
    const blockedText = hasBlocked ? `${blockedActions} blocked action(s)` : 'blocked actions unknown';
    const highText = hasHighFindings ? `${highFindings} high-severity finding(s)` : 'high-severity findings unknown';
    areas.push({
      name: 'ThumbGate Audit',
      level,
      explanation: truncateText(`${blockedText}, ${highText}`, MAX_TEXT_LEN),
    });
    explanations.push(truncateText(`ThumbGate recorded ${blockedText} and ${highText}`, MAX_TEXT_LEN));
  } else if (!auditKnown) {
    areas.push({
      name: 'ThumbGate Audit',
      level: RISK_LEVELS.TYPICAL,
      explanation: 'ThumbGate audit counts are missing or unknown (unverified)',
    });
    explanations.push('ThumbGate audit evidence is missing; zero-block status is unverified');
  } else {
    areas.push({
      name: 'ThumbGate Audit',
      level: RISK_LEVELS.LOW,
      explanation: 'Zero blocked actions and zero high-severity findings',
    });
  }

  const verificationKnown = typeof report.testsPassed === 'boolean' && typeof report.codeqlPassed === 'boolean';
  const verificationPassed = report.testsPassed === true && report.codeqlPassed === true;
  if (report.testsPassed === false || report.codeqlPassed === false) {
    areas.push({
      name: 'Verification',
      level: RISK_LEVELS.HIGH,
      explanation: truncateText(
        `Pending/failed checks: tests=${String(report.testsPassed)}, codeql=${String(report.codeqlPassed)}`,
        MAX_TEXT_LEN
      ),
    });
    explanations.push('Required local verification checks have not all passed');
  } else if (verificationPassed) {
    areas.push({
      name: 'Verification',
      level: RISK_LEVELS.LOW,
      explanation: 'Unit tests and CodeQL preflight passed',
    });
  } else if (report.testsPassed === true) {
    areas.push({
      name: 'Verification',
      level: RISK_LEVELS.TYPICAL,
      explanation: 'Unit tests passed; CodeQL preflight status is unknown',
    });
    explanations.push('CodeQL preflight verification status is unknown');
  } else {
    areas.push({
      name: 'Verification',
      level: RISK_LEVELS.TYPICAL,
      explanation: truncateText(
        `Verification evidence missing: tests=${String(report.testsPassed ?? 'unknown')}, codeql=${String(report.codeqlPassed ?? 'unknown')}`,
        MAX_TEXT_LEN
      ),
    });
    explanations.push('Verification check evidence is missing (tests/CodeQL status unknown)');
  }

  if (prLines > 700) {
    areas.push({
      name: 'Diff Size',
      level: prLines > 1000 ? RISK_LEVELS.VERY_HIGH : RISK_LEVELS.HIGH,
      explanation: truncateText(`${prLines} changed lines (ThumbGate ceiling is 1000)`, MAX_TEXT_LEN),
    });
  } else if (report.runtimeTouched) {
    areas.push({
      name: 'Runtime Impact',
      level: RISK_LEVELS.TYPICAL,
      explanation: 'Modifies packaged runtime or public UI behavior',
    });
  } else {
    areas.push({
      name: 'Runtime Impact',
      level: RISK_LEVELS.LOW,
      explanation: 'Additive tooling, docs, tests, or metadata only',
    });
  }

  const maxAreaLevel = areas.reduce((acc, area) => Math.max(acc, area.level), RISK_LEVELS.LOW);
  if (explanations.length === 0) {
    explanations.push(
      maxAreaLevel === RISK_LEVELS.LOW && auditKnown && verificationKnown && verificationPassed
        ? 'Contained additive change verified with zero ThumbGate blocks'
        : 'Standard runtime change verified against ThumbGate checks'
    );
  }

  const input = {
    level: options.level !== undefined ? options.level : maxAreaLevel,
    explanations: explanations.slice(0, MAX_EXPLANATIONS),
    areas: areas.slice(0, MAX_AREAS),
  };
  if (options.sha !== undefined) input.sha = options.sha;
  if (options.override !== undefined) input.override = options.override;
  return buildRiskScorePlugin(input);
}

function parseAreaArg(spec) {
  const firstColon = spec.indexOf(':');
  if (firstColon <= 0) {
    throw new Error(`Invalid --area "${spec}"; expected name:level[:explanation]`);
  }
  const name = spec.slice(0, firstColon);
  const rest = spec.slice(firstColon + 1);
  const secondColon = rest.indexOf(':');
  const levelStr = secondColon === -1 ? rest : rest.slice(0, secondColon);
  const level = Number(levelStr);
  const area = { name, level };
  if (secondColon !== -1) {
    const explanation = rest.slice(secondColon + 1);
    if (explanation.trim()) area.explanation = explanation;
  }
  return area;
}

function requireArg(argv, index, flag) {
  if (index >= argv.length || argv[index] === undefined) {
    throw new Error(`Missing value for ${flag}`);
  }
  return argv[index];
}

function runCli(argv = process.argv.slice(2)) {
  const opts = { explanations: [], areas: [] };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--help' || arg === '-h') {
      process.stdout.write(
        'Usage: node scripts/linear-review-extension.js [--level 1-4] [--sha 40hex] [--override] '
        + '[--explanation text]... [--area name:level[:explanation]]... '
        + '[--agent claude|codex|linear|pi|opencode] [--model name] [--visible|--hidden] [--json]\n'
      );
      return 0;
    }
    if (arg === '--level') opts.level = Number(requireArg(argv, ++i, arg));
    else if (arg === '--sha') opts.sha = requireArg(argv, ++i, arg);
    else if (arg === '--override') opts.override = true;
    else if (arg === '--explanation') opts.explanations.push(requireArg(argv, ++i, arg));
    else if (arg === '--area') opts.areas.push(parseAreaArg(requireArg(argv, ++i, arg)));
    else if (arg === '--agent') opts.agent = requireArg(argv, ++i, arg);
    else if (arg === '--model') opts.model = requireArg(argv, ++i, arg);
    else if (arg === '--visible') opts.visible = true;
    else if (arg === '--hidden') opts.visible = false;
    else if (arg === '--json') opts.json = true;
    else throw new Error(`Unknown option: ${arg}`);
  }

  const plugins = [];
  if (opts.level !== undefined) {
    const riskInput = { level: opts.level };
    if (opts.sha !== undefined) riskInput.sha = opts.sha;
    if (opts.override) riskInput.override = true;
    if (opts.explanations.length > 0) riskInput.explanations = opts.explanations;
    if (opts.areas.length > 0) riskInput.areas = opts.areas;
    plugins.push(buildRiskScorePlugin(riskInput));
  }
  if (opts.agent !== undefined) {
    const agentInput = { agent: opts.agent };
    if (opts.model !== undefined) agentInput.model = opts.model;
    plugins.push(buildOnBehalfOfPlugin(agentInput));
  }
  if (plugins.length === 0) {
    throw new Error('Specify at least --level <1-4> or --agent <name>');
  }

  const payload = { plugins };
  if (opts.visible !== undefined) payload.visible = opts.visible;
  const output = opts.json
    ? JSON.stringify(buildLinearExtensionEnvelope(payload))
    : formatLinearExtensionComment(payload);
  process.stdout.write(`${output}\n`);
  return 0;
}

if (require.main === module) {
  try {
    process.exitCode = runCli();
  } catch (err) {
    process.stderr.write(`linear-review-extension error: ${err.message}\n`);
    process.exitCode = 1;
  }
}

module.exports = {
  SUPPORTED_AGENTS,
  RISK_LEVELS,
  buildOnBehalfOfPlugin,
  buildRiskScorePlugin,
  buildLinearExtensionEnvelope,
  formatLinearExtensionComment,
  parseLinearExtensionComments,
  riskScoreFromThumbGateAudit,
  runCli,
};
