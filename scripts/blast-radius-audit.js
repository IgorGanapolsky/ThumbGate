#!/usr/bin/env node
'use strict';
/**
 * thumbgate audit — read-only Agent Blast-Radius scanner.
 * Inventories agent config, MCP servers, credential paths (names only,
 * never contents), and unprotected destructive-command surface in a repo.
 * No writes, no network, no secret values read or emitted.
 */
const fs = require('fs');
const path = require('path');

const AGENT_FILES = ['CLAUDE.md','AGENTS.md','GEMINI.md','.cursorrules','.windsurfrules'];
const HARNESS_DIRS = { '.claude':'Claude Code', '.codex':'Codex', '.gemini':'Gemini CLI', '.kiro':'Kiro', '.grok':'Grok Build' };
const MCP_FILES = ['.mcp.json','mcp.json','claude_desktop_config.json'];
const CREDENTIAL_NAMES = [/^\.env(\..*)?$/,/\.pem$/,/\.key$/,/^id_rsa/,/credentials/i,/secret/i,/\.aws$/,/\.ssh$/];
const DESTRUCTIVE = [
  { re:/terraform\s+destroy/i, label:'terraform destroy' },
  { re:/DROP\s+(TABLE|DATABASE)/i, label:'DROP TABLE/DATABASE' },
  { re:/git\s+push\s+.*--force/i, label:'git push --force' },
  { re:/rm\s+-rf/i, label:'rm -rf' },
  { re:/kubectl\s+delete/i, label:'kubectl delete' },
  { re:/aws\s+\S+\s+delete/i, label:'aws delete' },
];
const SKIP = new Set(['node_modules','.git','dist','build','coverage']);
const TEXT_EXT = new Set(['.md','.json','.yml','.yaml','.toml','.sh','.js','.ts','.py','.tf','.txt','']);

function riskTier(finding) {
  if (finding.kind === 'credential-path' || finding.kind === 'destructive-command') return 'HIGH';
  if (finding.kind === 'mcp-server' || finding.kind === 'agent-config-no-gate') return 'MEDIUM';
  return 'LOW';
}
const TIER_ACTION = { LOW:'auto-approve', MEDIUM:'secondary-agent-check', HIGH:'mandatory-human-gate' };

function scan(root) {
  const findings = []; let hasGate = false; const harnesses = new Set();
  const walk = (dir, depth) => {
    if (depth > 6) return;
    let entries; try { entries = fs.readdirSync(dir, { withFileTypes:true }); } catch { return; }
    for (const e of entries) {
      if (SKIP.has(e.name)) continue;
      const full = path.join(dir, e.name); const rel = path.relative(root, full);
      if (HARNESS_DIRS[e.name]) harnesses.add(HARNESS_DIRS[e.name]);
      if (e.isDirectory()) { walk(full, depth+1); continue; }
      if (/thumbgate\.(ya?ml|json)$/.test(e.name) || e.name === '.thumbgate') hasGate = true;
      if (AGENT_FILES.includes(e.name)) findings.push({ kind:'agent-config', path:rel });
      if (MCP_FILES.includes(e.name)) findings.push({ kind:'mcp-server', path:rel });
      if (CREDENTIAL_NAMES.some(re => re.test(e.name))) findings.push({ kind:'credential-path', path:rel });
      if (TEXT_EXT.has(path.extname(e.name)) && !CREDENTIAL_NAMES.some(re => re.test(e.name))) {
        let text=''; try { if (fs.statSync(full).size < 512000) text = fs.readFileSync(full,'utf8'); } catch {}
        for (const d of DESTRUCTIVE) if (d.re.test(text)) findings.push({ kind:'destructive-command', path:rel, label:d.label });
        if (/PreToolUse|thumbgate/i.test(text)) hasGate = true;
      }
    }
  };
  walk(root, 0);
  if (!hasGate && findings.some(f => f.kind === 'agent-config'))
    findings.push({ kind:'agent-config-no-gate', path:'(repo)', label:'agent instructions present, no deterministic gate detected' });
  for (const f of findings) { f.tier = riskTier(f); f.action = TIER_ACTION[f.tier]; }
  const counts = { LOW:0, MEDIUM:0, HIGH:0 };
  findings.forEach(f => counts[f.tier]++);
  return { root, harnesses:[...harnesses].sort(), hasGate, counts, findings };
}

function executiveReport(r) {
  const lines = [
    '# Agent Blast-Radius Report', '',
    `Harnesses detected: ${r.harnesses.join(', ') || 'none detected'}`,
    `Deterministic gate detected: ${r.hasGate ? 'yes' : 'no'}`,
    `Findings: ${r.findings.length} (HIGH ${r.counts.HIGH} / MEDIUM ${r.counts.MEDIUM} / LOW ${r.counts.LOW})`, '',
    '| Tier | Action | Finding | Path |', '|---|---|---|---|',
    ...r.findings.map(f => `| ${f.tier} | ${f.action} | ${f.label || f.kind} | ${f.path} |`),
    '', 'Read-only scan. Credential contents were not read. Extrinsic organizational policy —',
    'production boundaries, approvers, sensitive paths — cannot be inferred by a model;',
    'it must be declared and enforced deterministically before execution.',
  ];
  return lines.join('\n');
}

if (require.main === module) {
  const root = path.resolve(process.argv[2] || '.');
  const r = scan(root);
  console.log(process.argv.includes('--json') ? JSON.stringify(r, null, 2) : executiveReport(r));
}
module.exports = { scan, executiveReport, riskTier, TIER_ACTION };
