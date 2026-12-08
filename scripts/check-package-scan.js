#!/usr/bin/env node
'use strict';

// Pre-publish look at the tarball the way npm's publish-time scanner would (npm rejected thumbgate@1.92.1 on 2026-12-08
// and suspended the trusted publisher; the diff against 1.92.0 held no malicious code, so this guard exists to catch
// anything that reads as malware before a publish spends the trusted publisher). It fails on: native binaries, key and
// env files, install-time lifecycle scripts other than the known postinstall, credential-shaped strings that are real
// formats (the documented EXAMPLE keys are fine), long base64 blobs, webhook URLs, and eval/Function of decoded text.
const fs = require('node:fs');
const path = require('node:path');
const { execFileSync } = require('node:child_process');

const ROOT = path.join(__dirname, '..');
const FORBIDDEN_FILE_RE = /(^|\/)(\.env(\..*)?|.*\.(node|so|dylib|dll|exe|wasm|pem|key|p12|pfx|jks))$/i;
const ALLOWED_LIFECYCLE = { postinstall: /^node bin\/postinstall\.js( \|\| true)?$/ };
// Only scripts that run on a consumer's `npm install` count; prepare and prepublish never run for a registry install.
const LIFECYCLE = ['preinstall', 'install', 'postinstall'];
const SECRET_RES = [
  ['github token', /\bgh[pousr]_[A-Za-z0-9]{36,}\b/],
  ['aws access key', /\b(?:AKIA|ASIA)(?![0-9A-Z]*EXAMPLE)[0-9A-Z]{16}\b/],
  ['stripe live key', /\b[sr]k_live_[A-Za-z0-9]{16,}\b/],
  ['anthropic key', /\bsk-ant-[A-Za-z0-9_-]{30,}\b/],
  ['slack token', /\bxox[abprs]-[0-9A-Za-z-]{20,}\b/],
  ['npm token', /\bnpm_[A-Za-z0-9]{36}\b/],
  ['private key block', /-----BEGIN (?:[A-Z]+ )?PRIVATE KEY-----\s*[A-Za-z0-9+/=\r\n]{60,}/],
  ['webhook url', /\b(?:discord(?:app)?\.com\/api\/webhooks|hooks\.slack\.com\/services)\/[\w/-]{10,}/],
  ['base64 blob', /[A-Za-z0-9+/]{400,}={0,2}/],
  ['eval of decoded text', /\b(?:eval|new Function)\s*\(\s*(?:atob|Buffer\.from)\(/],
];

function packedFiles(root) {
  const out = execFileSync('npm', ['pack', '--dry-run', '--json', '--ignore-scripts'], { cwd: root, encoding: 'utf8', maxBuffer: 64 * 1024 * 1024, stdio: ['ignore', 'pipe', 'ignore'] });
  return JSON.parse(out)[0].files.map((f) => f.path);
}

function scanPackage(root = ROOT, files = packedFiles(root)) {
  const problems = [];
  const pkg = JSON.parse(fs.readFileSync(path.join(root, 'package.json'), 'utf8'));
  // npm's dual-use declaration must persist: a publish that drops contentPolicy or DISCLOSURE is rejected.
  if (!pkg.contentPolicy || pkg.contentPolicy.class !== 'dual-use') problems.push('package.json lost contentPolicy.class "dual-use"');
  if (!files.includes('DISCLOSURE')) problems.push('DISCLOSURE is missing from the tarball');
  for (const name of LIFECYCLE) {
    const cmd = pkg.scripts && pkg.scripts[name];
    if (cmd && !(ALLOWED_LIFECYCLE[name] && ALLOWED_LIFECYCLE[name].test(cmd))) problems.push(`lifecycle script "${name}": ${cmd}`);
  }
  for (const file of files) {
    if (FORBIDDEN_FILE_RE.test(file)) { problems.push(`forbidden file in tarball: ${file}`); continue; }
    if (!/\.(js|cjs|mjs|json|html|md|sh|yml|yaml|txt|py|ts)$/i.test(file)) continue;
    let text;
    try { text = fs.readFileSync(path.join(root, file), 'utf8'); } catch { continue; }
    for (const [label, re] of SECRET_RES) if (re.test(text)) problems.push(`${label} in ${file}`);
  }
  return problems;
}

if (require.main === module) {
  const problems = scanPackage();
  if (problems.length) {
    console.error('Package scan guard failed:\n - ' + problems.join('\n - '));
    process.exit(1);
  }
  console.log('Package scan guard passed.');
}

module.exports = { scanPackage, SECRET_RES, FORBIDDEN_FILE_RE };
