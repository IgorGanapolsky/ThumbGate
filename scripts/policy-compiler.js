'use strict';
/**
 * thumbgate.yaml multi-harness policy compiler (spec + reference code).
 * One extrinsic organizational policy compiles to identical PreToolUse
 * hook descriptors for Claude Code, Codex, Gemini CLI, Kiro, Grok Build.
 * Parsing is a strict subset: top-level scalars + `deny:`/`approve:` lists.
 * Unknown keys fail closed (throw), never silently dropped.
 */
const HARNESSES = ['claude-code','codex','gemini-cli','kiro','grok-build'];
const KNOWN = new Set(['version','org','deny','approve','approvers','sensitive_paths']);

function parsePolicy(text) {
  const policy = { deny:[], approve:[], approvers:[], sensitive_paths:[] };
  let section = null;
  for (const raw of text.split('\n')) {
    const line = raw.replace(/#.*$/,'').trimEnd();
    if (!line.trim()) continue;
    const item = line.match(/^\s+-\s+(.+)$/);
    if (item && section) { policy[section].push(item[1].trim()); continue; }
    const kv = line.match(/^([a-z_]+):\s*(.*)$/);
    if (!kv) throw new Error(`unparseable policy line: ${raw}`);
    const [, key, val] = kv;
    if (!KNOWN.has(key)) throw new Error(`unknown policy key (fail closed): ${key}`);
    if (Array.isArray(policy[key])) { section = key; if (val) policy[key].push(val); }
    else { section = null; policy[key] = val; }
  }
  if (!policy.org) throw new Error('policy.org is required: extrinsic policy is org-owned');
  return policy;
}

function compile(policy) {
  return HARNESSES.map(harness => ({
    harness, hook:'PreToolUse', org:policy.org,
    rules:[
      ...policy.deny.map(pattern => ({ pattern, decision:'deny' })),
      ...policy.sensitive_paths.map(pattern => ({ pattern, decision:'require-approval', approvers:policy.approvers })),
      ...policy.approve.map(pattern => ({ pattern, decision:'require-approval', approvers:policy.approvers })),
    ],
    defaultDecision:'allow-with-receipt', // never auto-approve HIGH; see risk rubric
  }));
}
module.exports = { parsePolicy, compile, HARNESSES };
