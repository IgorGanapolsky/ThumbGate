'use strict';

const crypto = require('node:crypto');
const path = require('node:path');

const REPO_ROOT = path.resolve(__dirname, '..', '..');
const securityBaseline = require(path.join(REPO_ROOT, 'scripts', 'security-baseline'));
const gatesEngine = require(path.join(REPO_ROOT, 'scripts', 'gates-engine'));

const DECISION_SEVERITY = { deny: 'high', ask: 'medium', warn: 'low' };

function toUtcRfc3339(date = new Date()) {
  return new Date(date).toISOString();
}

function redactCommand(cmd) {
  let out = String(cmd || '').trim();
  const secrets = securityBaseline.findSecrets(out);
  for (const s of secrets) {
    if (s.sample && s.sample.length >= 4) {
      out = out.replace(/[A-Za-z0-9_\-]{20,}/g, '[REDACTED_SECRET]');
    }
  }
  return out.length > 240 ? `${out.slice(0, 237)}...` : out;
}

function evaluateCommandItem(item) {
  const command = typeof item === 'string' ? item : String(item?.command || '');
  if (!command.trim()) return [];
  const findings = [];
  const seenGates = new Set();

  const baseline = securityBaseline.evaluateSecurityBaseline({
    tool_name: 'Bash',
    tool_input: { command },
  });
  for (const f of baseline.findings || []) {
    if (!f || f.decision === 'allow') continue;
    const key = `${f.gate}:${f.decision}`;
    if (seenGates.has(key)) continue;
    seenGates.add(key);
    findings.push({
      gate: f.gate || 'security-baseline',
      decision: f.decision,
      severity: DECISION_SEVERITY[f.decision] || 'medium',
      message: f.message || 'Blocked by ThumbGate security baseline.',
      command: redactCommand(command),
      filePath: item?.filePath || null,
      line: typeof item?.line === 'number' ? item.line : null,
    });
  }

  const rawGate = gatesEngine.run({ tool_name: 'Bash', tool_input: { command } });
  if (rawGate) {
    try {
      const parsed = JSON.parse(rawGate);
      const hookOut = parsed?.hookSpecificOutput;
      const decision = hookOut?.permissionDecision;
      if (decision === 'deny' || decision === 'ask') {
        const reason = String(hookOut.permissionDecisionReason || '');
        const gateMatch = reason.match(/\[GATE:([^\]]+)\]/);
        const gateId = gateMatch ? gateMatch[1] : 'policy-gate';
        const key = `${gateId}:${decision}`;
        if (!seenGates.has(key)) {
          seenGates.add(key);
          findings.push({
            gate: gateId,
            decision,
            severity: DECISION_SEVERITY[decision] || 'high',
            message: reason.split('\n')[0].replace(/^\[GATE:[^\]]+\]\s*/, '').trim(),
            command: redactCommand(command),
            filePath: item?.filePath || null,
            line: typeof item?.line === 'number' ? item.line : null,
          });
        }
      }
    } catch { /* ignore non-JSON gate output */ }
  }

  const secrets = securityBaseline.findSecrets(command);
  for (const s of secrets) {
    const key = `secret-${s.label}:deny`;
    if (seenGates.has(key)) continue;
    seenGates.add(key);
    findings.push({
      gate: `secret-${s.label}`,
      decision: 'deny',
      severity: 'high',
      message: `Potential hardcoded secret detected (${s.label}). Remove the secret and use an Entire Service Account or KMS.`,
      command: redactCommand(command),
      filePath: item?.filePath || null,
      line: typeof item?.line === 'number' ? item.line : null,
    });
  }

  return findings;
}

function evaluateChange({ commands = [], branch = 'main', headSha, detailsUrl = 'https://thumbgate.ai', now = new Date() }) {
  const allFindings = [];
  for (const item of commands) {
    allFindings.push(...evaluateCommandItem(item));
  }

  const hasDeny = allFindings.some((f) => f.decision === 'deny');
  const hasAsk = allFindings.some((f) => f.decision === 'ask');
  const conclusion = hasDeny ? 'failure' : (hasAsk ? 'action_required' : 'success');
  const timestamp = toUtcRfc3339(now);
  const scanId = `tg-${(headSha || 'local').slice(0, 12)}-${crypto.randomBytes(4).toString('hex')}`;

  const checkSuite = {
    key: 'thumbgate-policy-gate',
    name: 'ThumbGate Pre-Execution Policy Gate',
    external_id: scanId,
    details_url: detailsUrl,
    status: 'completed',
    conclusion,
    external_updated_at: timestamp,
    completed_at: timestamp,
  };

  const comments = allFindings.slice(0, 100).map((f, idx) => {
    const location = f.filePath && f.line >= 1
      ? { granularity: 'line', file_path: f.filePath, start_line: f.line, selected_text: f.command }
      : (f.filePath ? { granularity: 'file', file_path: f.filePath } : { granularity: 'whole_change' });
    return {
      client_id: `thumbgate:${f.gate}:${f.filePath || 'change'}:${f.line || idx}`.slice(0, 255),
      body: `**ThumbGate [${f.gate}] (${f.decision})**: ${f.message}\n\nCommand: \`${f.command}\`\n\nEnforce locally before execution: https://thumbgate.ai`,
      severity: f.severity,
      confidence: f.decision === 'deny' ? 0.95 : 0.8,
      location,
    };
  });

  const summary = allFindings.length === 0
    ? 'ThumbGate policy gate passed with 0 safety or secret findings.'
    : `ThumbGate flagged ${allFindings.length} policy finding(s) (${hasDeny ? 'blocking' : 'review needed'}).`;

  return {
    branch,
    headSha,
    scanId,
    conclusion,
    findings: allFindings,
    checkSuite,
    trailReview: { summary, comments, conclusion: 'success' },
  };
}

module.exports = { evaluateCommandItem, evaluateChange, redactCommand, toUtcRfc3339 };
