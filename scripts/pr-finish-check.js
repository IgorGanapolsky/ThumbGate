#!/usr/bin/env node
'use strict';

/**
 * pr-finish-check.js
 *
 * Shift-left pre-push check for ThumbGate PRs. Runs in one command before pushing:
 *   1. PR changed-line ceiling (<= 1000 via scripts/pr-size-check.js)
 *   2. Packaged-file budget receipt check (catches package-boundary drift before CI)
 *   3. GitHub Actions workflow YAML syntax validation (catches flow-scalar/mapping errors)
 *   4. CodeQL preflight on changed JS/TS files (0 errors)
 *   5. Changeset check when release-relevant files change (scripts/changeset-check.js)
 *   6. Design-review EGM check when protected files change (scripts/egm-preflight.js)
 */

const fs = require('node:fs');
const path = require('node:path');
const { execFileSync } = require('node:child_process');

const WORKFLOW_YAML_RE = /^\.github\/workflows\/[^/]+\.ya?ml$/i;
const JS_TS_RE = /\.(?:[cm]?js|[cm]?ts|jsx|tsx)$/i;
const RECEIPT_RE = /^tests\/package-budget\/receipts\/[^/]+\.json$/;
const LEADING_QUOTE_TAIL_RE = /^\s*run:\s*"[^"\n]+"\s+[^#\s]/;

function runNode(scriptPath, args, cwd) {
  try {
    const stdout = execFileSync(process.execPath, [scriptPath, ...args], {
      cwd,
      encoding: 'utf8',
      timeout: 30000,
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    return { ok: true, status: 0, stdout: stdout.trim(), stderr: '' };
  } catch (err) {
    return {
      ok: false,
      status: typeof err.status === 'number' ? err.status : 1,
      stdout: String(err.stdout || '').trim(),
      stderr: String(err.stderr || err.message || '').trim(),
    };
  }
}

function listChangedFiles(base, head, cwd) {
  const out = execFileSync('git', ['diff', '--name-only', `${base}...${head}`], {
    cwd,
    encoding: 'utf8',
    timeout: 15000,
  });
  return out.split('\n').map((s) => s.trim()).filter(Boolean);
}

function detectPackagedFileChanges(changedFiles = [], pkgFiles = []) {
  const entries = (Array.isArray(pkgFiles) ? pkgFiles : []).map((p) => String(p).replace(/^\.\//, ''));
  const touched = [];
  for (const file of changedFiles) {
    const norm = String(file || '').replace(/^\.\//, '');
    const matched = entries.some((entry) => {
      if (entry.endsWith('/')) return norm.startsWith(entry);
      return norm === entry || norm.startsWith(`${entry}/`);
    });
    if (matched) touched.push(norm);
  }
  const receipts = changedFiles.filter((f) => RECEIPT_RE.test(f));
  return {
    touchedPackagedFiles: touched,
    receipts,
    needsReceiptCheck: touched.length > 0,
    hasReceiptInDiff: receipts.length > 0,
  };
}

function validateYamlText(text, filePath, { yamlLoad = null, rubyCheck = null } = {}) {
  if (typeof yamlLoad === 'function') {
    try {
      yamlLoad(text);
      return { ok: true, file: filePath };
    } catch (err) {
      return { ok: false, file: filePath, error: err && err.message ? err.message : String(err) };
    }
  }
  if (typeof rubyCheck === 'function') {
    const rb = rubyCheck(text, filePath);
    if (!rb.skippedParser) return rb;
  }
  const lines = String(text || '').split('\n');
  for (let i = 0; i < lines.length; i += 1) {
    if (LEADING_QUOTE_TAIL_RE.test(lines[i])) {
      return {
        ok: false,
        file: filePath,
        error: `Line ${i + 1}: double-quoted YAML run scalar has unquoted trailing tokens; wrap in single quotes or block scalar (|)`,
      };
    }
  }
  return { ok: true, file: filePath };
}

function defaultRubyYamlCheck(text, filePath) {
  try {
    execFileSync('ruby', ['-ryaml', '-e', 'YAML.safe_load(STDIN.read, aliases: true)'], {
      input: text,
      encoding: 'utf8',
      timeout: 5000,
      stdio: ['pipe', 'pipe', 'pipe'],
    });
    return { ok: true, file: filePath };
  } catch (err) {
    if (err && err.code === 'ENOENT') return { ok: true, file: filePath, skippedParser: true };
    const detail = String(err.stderr || err.message || '').trim().split('\n')[0];
    return { ok: false, file: filePath, error: detail || 'YAML parse failed' };
  }
}

function validateWorkflowYamlFiles(changedFiles = [], cwd = process.cwd(), opts = {}) {
  let yamlLoad = opts.yamlLoad || null;
  if (!yamlLoad) {
    try { yamlLoad = require('js-yaml').load; } catch { yamlLoad = null; }
  }
  const rubyCheck = opts.rubyCheck || defaultRubyYamlCheck;
  const targets = changedFiles.filter((f) => WORKFLOW_YAML_RE.test(f));
  const results = [];
  for (const rel of targets) {
    const abs = path.join(cwd, rel);
    if (!fs.existsSync(abs)) continue;
    const text = fs.readFileSync(abs, 'utf8');
    results.push(validateYamlText(text, rel, { yamlLoad, rubyCheck }));
  }
  const failures = results.filter((r) => !r.ok);
  return {
    ok: failures.length === 0,
    checked: results.length,
    failures,
  };
}

function evaluatePrFinishChecks({
  base = 'origin/main',
  head = 'HEAD',
  cwd = process.cwd(),
  changedFiles = null,
  pkgFiles = null,
  prSizeResult = null,
  workflowYamlResult = null,
  codeqlResult = null,
  changesetResult = null,
  egmResult = null,
} = {}) {
  const files = Array.isArray(changedFiles) ? changedFiles : listChangedFiles(base, head, cwd);
  const pkgList = Array.isArray(pkgFiles)
    ? pkgFiles
    : (JSON.parse(fs.readFileSync(path.join(cwd, 'package.json'), 'utf8')).files || []);

  const sizeRes = prSizeResult || runNode(path.join(cwd, 'scripts', 'pr-size-check.js'), ['--base', base, '--head', head], cwd);
  const pkgRes = detectPackagedFileChanges(files, pkgList);
  const yamlRes = workflowYamlResult || validateWorkflowYamlFiles(files, cwd);

  const jsFiles = files.filter((f) => JS_TS_RE.test(f) && fs.existsSync(path.join(cwd, f)));
  const cqlRes = codeqlResult || (jsFiles.length > 0
    ? runNode(path.join(cwd, 'scripts', 'codeql-preflight.js'), ['--files', jsFiles.join(',')], cwd)
    : { ok: true, stdout: 'no changed JS/TS files', stderr: '' });

  const csRes = changesetResult || runNode(path.join(cwd, 'scripts', 'changeset-check.js'), [`--base=${base}`], cwd);

  let egm = egmResult;
  if (!egm) {
    const pre = runNode(path.join(cwd, 'scripts', 'egm-preflight.js'), ['--base', base, '--json'], cwd);
    let parsed = null;
    try { parsed = JSON.parse(pre.stdout || ''); } catch { parsed = null; }
    if (!parsed || typeof parsed !== 'object' || (!pre.ok && !Array.isArray(parsed.protectedFiles))) {
      egm = { ok: false, required: true, detail: `egm-preflight failed: ${pre.stderr || pre.stdout || 'invalid JSON output'}` };
    } else {
      const protectedList = Array.isArray(parsed.protectedFiles) ? parsed.protectedFiles : [];
      const required = protectedList.length > 0;
      if (required) {
        const gate = runNode(path.join(cwd, 'scripts', 'design-review-gate.js'), ['check', '--base', base], cwd);
        egm = {
          ok: gate.ok,
          required: true,
          detail: gate.ok
            ? `design-review stamp valid (${protectedList.length} protected file(s))`
            : (gate.stderr || gate.stdout || `design-review check failed for ${protectedList.join(', ')}`),
        };
      } else if (!pre.ok) {
        egm = { ok: false, required: false, detail: `egm-preflight reported errors: ${(parsed.errors || []).join('; ') || pre.stderr || 'failed'}` };
      } else {
        egm = { ok: true, required: false, detail: 'no protected files changed' };
      }
    }
  }

  const checks = [
    { name: 'pr-size', ok: Boolean(sizeRes.ok), detail: sizeRes.stdout || sizeRes.stderr || 'unknown' },
    { name: 'workflow-yaml', ok: Boolean(yamlRes.ok), detail: yamlRes.ok ? `${yamlRes.checked} workflow file(s) valid` : yamlRes.failures.map((f) => `${f.file}: ${f.error}`).join('; ') },
    { name: 'codeql-preflight', ok: Boolean(cqlRes.ok), detail: cqlRes.stdout || cqlRes.stderr || 'unknown' },
    { name: 'changeset-check', ok: Boolean(csRes.ok), detail: csRes.stdout || csRes.stderr || 'ok' },
    {
      name: 'package-budget-receipt',
      ok: true,
      warning: pkgRes.needsReceiptCheck && !pkgRes.hasReceiptInDiff,
      detail: pkgRes.needsReceiptCheck
        ? (pkgRes.hasReceiptInDiff
          ? `${pkgRes.touchedPackagedFiles.length} packaged file(s) touched; ${pkgRes.receipts.length} receipt(s) present (verify tests/package-boundary.test.js)`
          : `${pkgRes.touchedPackagedFiles.length} packaged file(s) touched (${pkgRes.touchedPackagedFiles.slice(0, 3).join(', ')}) with no package-budget receipt in diff; run tests/package-boundary.test.js`)
        : 'no packaged runtime files touched',
    },
    { name: 'design-review', ok: Boolean(egm.ok), detail: egm.detail },
  ];

  const ok = checks.every((c) => c.ok);
  return { ok, base, head, changedFileCount: files.length, checks };
}

function formatFinishReport(report) {
  const lines = [`PR Finish Gate: ${report.ok ? 'PASS' : 'FAIL'} (${report.changedFileCount} changed file(s) vs ${report.base})`];
  for (const c of report.checks) {
    const tag = !c.ok ? 'FAIL' : (c.warning ? 'WARN' : 'PASS');
    lines.push(`  [${tag}] ${c.name}: ${c.detail}`);
  }
  return `${lines.join('\n')}\n`;
}

function main() {
  const args = process.argv.slice(2);
  const baseIdx = args.indexOf('--base');
  const headIdx = args.indexOf('--head');
  const base = baseIdx >= 0 && args[baseIdx + 1] ? args[baseIdx + 1] : 'origin/main';
  const head = headIdx >= 0 && args[headIdx + 1] ? args[headIdx + 1] : 'HEAD';
  const asJson = args.includes('--json');
  const report = evaluatePrFinishChecks({ base, head, cwd: process.cwd() });
  process.stdout.write(asJson ? `${JSON.stringify(report, null, 2)}\n` : formatFinishReport(report));
  if (!report.ok) process.exit(1);
}

if (require.main === module) main();

module.exports = {
  detectPackagedFileChanges,
  evaluatePrFinishChecks,
  formatFinishReport,
  validateWorkflowYamlFiles,
  validateYamlText,
};
