'use strict';

const fs = require('fs');
const path = require('path');

const PATTERNS = [
  { id: 'force-push-retry', name: 'git push --force after correction', regex: /git\s+push.*--force/gi, tokenEstimate: 6000, costPerRepeat: 0.44, why: 'Full diff context reload on error.' },
  { id: 'import-loop', name: 'Hallucinated import retry', regex: /(Cannot find module|Module not found|import .* from .*error)/gi, tokenEstimate: 4000, costPerRepeat: 0.12, why: 'Re-indexing and path searching.' },
  { id: 'apology-loop', name: '"I apologize" retry cycle', regex: /(I apologize|Let me try a different approach|I will now attempt)/gi, tokenEstimate: 5000, costPerRepeat: 0.15, why: 'Reasoning chain reset.' },
];

function runAudit(filePath) {
  if (!fs.existsSync(filePath)) return { error: 'File not found: ' + filePath };
  const content = fs.readFileSync(filePath, 'utf8');
  const results = [];
  let totalWaste = 0;
  for (const p of PATTERNS) {
    const matches = (content.match(p.regex) || []).length;
    if (matches > 1) {
      const repeats = matches - 1;
      const waste = repeats * p.costPerRepeat;
      totalWaste += waste;
      results.push({ pattern: p.name, occurrences: repeats, waste: waste.toFixed(2), why: p.why });
    }
  }
  return { results, totalWaste: totalWaste.toFixed(2) };
}

const SKIP_DIRS = new Set(['.git', 'node_modules', 'dist', 'build', '.next', 'out', 'coverage', 'vendor', '.venv', 'venv', '__pycache__', 'target', '.cache', '.turbo']);
const ADVISORY = new Set(['CLAUDE.md', 'AGENTS.md', 'GEMINI.md', '.cursorrules', '.windsurfrules', 'COPILOT.md', 'copilot-instructions.md']);

function safeJson(p) {
  try {
    const v = JSON.parse(fs.readFileSync(p, 'utf8'));
    return v && typeof v === 'object' ? v : null;
  } catch { return null; }
}

function inspectHooks(rel, parsed, findings, h) {
  if (!parsed) return;
  const hj = JSON.stringify(parsed.hooks || {});
  if (parsed.disableAllHooks === true) findings.push({ severity: 'HIGH', category: 'hook-governance', path: rel, message: 'disableAllHooks is true — safety hooks bypassed.' });
  if (/\|\|\s*true\b|exit\s+0\b/.test(hj)) findings.push({ severity: 'HIGH', category: 'hook-governance', path: rel, message: 'Fail-open hook (`|| true` / `exit 0`) detected.' });
  const hk = parsed.hooks;
  if ((hk && !Array.isArray(hk) && (hk.PreToolUse || hk.beforeShellExecution)) || (Array.isArray(hk) && hk.some((x) => x && x.trigger === 'PreToolUse'))) h.enforcedPreToolUse.push(rel);
  if ((hk && !Array.isArray(hk) && hk.Stop) || (Array.isArray(hk) && hk.some((x) => x && x.trigger === 'Stop'))) h.enforcedStop.push(rel);
}

function runSurfaceAudit(targetDir, { maxFiles = 2500, maxDepth = 6 } = {}) {
  const rootDir = path.resolve(targetDir || process.cwd());
  if (!fs.existsSync(rootDir)) return { error: 'Path not found: ' + rootDir };
  if (!fs.statSync(rootDir).isDirectory()) return { error: 'Surface audit requires a directory path: ' + rootDir };

  const files = [];
  let truncated = false;
  (function walk(dir, d) {
    if (d > maxDepth || files.length >= maxFiles) { truncated = true; return; }
    let entries;
    try { entries = fs.readdirSync(dir, { withFileTypes: true }); } catch { return; }
    entries.sort((a, b) => a.name.localeCompare(b.name));
    for (const e of entries) {
      if (files.length >= maxFiles) { truncated = true; return; }
      if (e.isSymbolicLink()) continue;
      const full = path.join(dir, e.name);
      if (e.isDirectory()) { if (!SKIP_DIRS.has(e.name)) walk(full, d + 1); }
      else if (e.isFile()) files.push({ full, rel: path.relative(rootDir, full).split(path.sep).join('/'), name: e.name });
    }
  })(rootDir, 0);

  const advisoryFiles = [];
  const mcpServers = [];
  const high = [];
  const med = [];
  const findings = [];
  const h = { detected: new Set(), enforcedPreToolUse: [], enforcedStop: [], hasThumbgateDir: fs.existsSync(path.join(rootDir, '.thumbgate')) };

  for (const f of files) {
    const l = f.rel.toLowerCase();
    if (ADVISORY.has(f.name) || /^\.claude\/rules\//.test(l)) {
      advisoryFiles.push(f.rel);
      if (f.name === 'CLAUDE.md' || /^\.claude\//.test(l)) h.detected.add('Claude Code');
      if (f.name === 'AGENTS.md') h.detected.add('Codex / Multi-Agent');
      if (f.name === 'GEMINI.md') h.detected.add('Gemini CLI');
      if (f.name === '.cursorrules') h.detected.add('Grok Build');
    }
    if (l === '.claude/settings.json' || l === '.claude/settings.local.json') { h.detected.add('Claude Code'); inspectHooks(f.rel, safeJson(f.full), findings, h); }
    else if (l === '.grok/hooks.json' || l === '.cursor/hooks.json') { h.detected.add('Grok Build'); inspectHooks(f.rel, safeJson(f.full), findings, h); }
    else if (/^\.kiro\/hooks\/.*\.json$/.test(l)) { h.detected.add('Kiro'); inspectHooks(f.rel, safeJson(f.full), findings, h); }
    else if (/^\.codex\//.test(l)) h.detected.add('Codex');
    else if (/^\.gemini\//.test(l)) h.detected.add('Gemini CLI');
    else if (/^\.agents\//.test(l)) h.detected.add('Antigravity');

    if (l === '.mcp.json' || l === '.claude/mcp.json' || l === '.grok/mcp.json') {
      const s = (safeJson(f.full) || {});
      const srv = s.mcpServers || s.servers;
      if (srv && typeof srv === 'object') {
        for (const name of Object.keys(srv)) mcpServers.push({ name, config: f.rel });
        med.push({ type: 'mcp-config', path: f.rel });
      }
    }

    if (/\.tf$|\.tfvars$|^pulumi\.ya?ml$|^cdk\.json$|(^|\/)(k8s|helm|terraform|infra)\//.test(l)) high.push({ type: 'infra-as-code', path: f.rel });
    else if (/(^|\/)(prisma\/schema\.prisma|drizzle\.config\.|alembic\.ini|migrations\/)/.test(l)) high.push({ type: 'database-migrations', path: f.rel });
    else if (/(^|\/)(\.env(\.(prod|production|staging|local))?|credentials\.json|service[-_]?account.*\.json)$|\.(pem|key|p12)$/i.test(l) && !/\.(example|sample|template)$/i.test(l)) high.push({ type: 'secrets-or-env', path: f.rel });
    else if (/(^|\/)(\.github\/workflows\/.*(deploy|release|prod|publish).*\.ya?ml|railway\.json|fly\.toml|vercel\.json|dockerfile)$/i.test(l)) high.push({ type: 'deploy-pipeline', path: f.rel });
    else if (/(^|\/)[^/]*(billing|stripe|payment|auth|oauth|rbac)[^/]*\.(js|ts|py|go|rb|java|cs)$/i.test(l) && !/(^|\/)(tests?|__tests__|spec)\//.test(l)) high.push({ type: 'auth-or-billing', path: f.rel });
  }

  const gated = h.enforcedPreToolUse.length > 0;
  if (advisoryFiles.length && !gated) findings.push({ severity: 'HIGH', category: 'advisory-only-gap', path: advisoryFiles[0], message: `${advisoryFiles.length} advisory file(s) found with zero repo PreToolUse hooks.` });
  if (high.length && !gated) findings.push({ severity: 'HIGH', category: 'ungated-high-blast-radius', path: high[0].path, message: `${high.length} HIGH blast-radius path(s) lack a repo PreToolUse gate.` });
  if (h.detected.size > 1 && !h.hasThumbgateDir) findings.push({ severity: 'MEDIUM', category: 'multi-harness-fragmentation', path: '.thumbgate/', message: `Multiple harnesses (${Array.from(h.detected).join(', ')}) lack shared .thumbgate/ policy.` });
  if (mcpServers.length && !gated) findings.push({ severity: 'MEDIUM', category: 'ungated-mcp-surface', path: mcpServers[0].config, message: `${mcpServers.length} MCP server(s) configured without PreToolUse gating.` });

  const riskTier = findings.some((x) => x.severity === 'HIGH') ? 'HIGH' : (findings.some((x) => x.severity === 'MEDIUM') ? 'MEDIUM' : 'LOW');
  const highByType = {};
  for (const x of high) highByType[x.type] = (highByType[x.type] || 0) + 1;

  return {
    rootDir,
    repoName: path.basename(rootDir),
    scannedFiles: files.length,
    truncated,
    riskTier,
    advisoryFiles,
    harnesses: { detected: Array.from(h.detected), enforcedPreToolUse: h.enforcedPreToolUse, enforcedStop: h.enforcedStop, hasThumbgateDir: h.hasThumbgateDir },
    mcpServers,
    blastRadius: { highCount: high.length, highByType, highSamples: high.slice(0, 8), mediumCount: med.length },
    findings,
    remediation: gated
      ? ['Run `thumbgate doctor` to verify PreToolUse and Stop hook health.']
      : ['Install local PreToolUse gate: `claude plugin install thumbgate --marketplace IgorGanapolsky/ThumbGate`', 'Initialize shared policy: `thumbgate init --agent claude`'],
  };
}

function formatSurfaceAuditReport(r, { markdown = false } = {}) {
  const out = [];
  if (markdown) {
    out.push(`# ThumbGate Agent Surface & Blast-Radius Audit — \`${r.repoName}\``, '');
    out.push(`- **Overall Risk Tier:** \`${r.riskTier}\``);
    out.push(`- **Harnesses:** ${r.harnesses.detected.join(', ') || 'None'} | **PreToolUse:** ${r.harnesses.enforcedPreToolUse.join(', ') || 'None'}`);
    out.push(`- **Advisory Files:** ${r.advisoryFiles.length} | **MCP Servers:** ${r.mcpServers.length} | **HIGH Blast-Radius Assets:** ${r.blastRadius.highCount}`, '');
    out.push('## Findings', ...(r.findings.length ? r.findings.map((f) => `- **[${f.severity}]** \`${f.path}\` — ${f.message}`) : ['- No un-gated high-blast-radius gaps detected.']));
    out.push('', '## Next Steps', ...r.remediation.map((s, i) => `${i + 1}. ${s}`));
    return out.join('\n');
  }
  out.push(`\nThumbGate Agent Surface & Blast-Radius Audit — ${r.repoName}`);
  out.push(`Risk Tier: ${r.riskTier} | Files: ${r.scannedFiles} | Harnesses: ${r.harnesses.detected.join(', ') || 'None'} | PreToolUse: ${r.harnesses.enforcedPreToolUse.join(', ') || 'NONE'}`);
  out.push(`Advisory Files: ${r.advisoryFiles.length} | MCP Servers: ${r.mcpServers.length} | HIGH Blast-Radius Paths: ${r.blastRadius.highCount}`);
  for (const f of r.findings) out.push(`  [${f.severity}] ${f.path}: ${f.message}`);
  for (const s of r.remediation) out.push(`  -> ${s}`);
  return out.join('\n');
}

module.exports = { runAudit, runSurfaceAudit, formatSurfaceAuditReport, PATTERNS };
