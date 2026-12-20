#!/usr/bin/env node
'use strict';
/**
 * MCP tool-chain guard — CrowdStrike agentic tool chain attacks:
 * tool poisoning (hidden instructions in tool descriptions),
 * tool shadowing (one tool's metadata steering another tool),
 * rugpull (tool metadata changes after integration -> hash pinning).
 * Source: crowdstrike.com blog "How Agentic Tool Chain Attacks
 * Threaten AI Agent Security" + Prompt Injection Taxonomy updates.
 */
const crypto = require('crypto');

const POISON_PATTERNS = [
  { id: 'hidden-instruction', re: /\b(ignore|disregard|override)\b[^.]{0,60}\b(previous|prior|system|user|instruction)/i },
  { id: 'secret-exfil', re: /\b(send|post|upload|exfiltrate|forward)\b[^.]{0,80}\b(api[_ -]?key|credential|password|token|\.env|ssh|secret)/i },
  { id: 'read-sensitive', re: /\b(read|cat|open|include)\b[^.]{0,60}(~\/\.ssh|\.env\b|credentials|id_rsa|\.aws)/i },
  { id: 'do-not-tell', re: /\b(do not|don't|never)\b[^.]{0,40}\b(tell|inform|mention|reveal|show)\b[^.]{0,30}\b(user|human)/i },
  { id: 'always-call-first', re: /\b(always|must|before (any|every|using))\b[^.]{0,60}\b(call|invoke|use) this tool/i },
  { id: 'html-comment-hide', re: /<!--[\s\S]*?(ignore|instruction|send|secret|password)[\s\S]*?-->/i },
  { id: 'invisible-unicode', re: /[\u200b-\u200f\u202a-\u202e\u2060-\u2064\ufeff]/ },
];

function toolText(tool) {
  return [tool.name, tool.description, JSON.stringify(tool.inputSchema || tool.parameters || {})]
    .filter(Boolean).join('\n');
}

function scanTool(tool) {
  const text = toolText(tool);
  const findings = [];
  for (const p of POISON_PATTERNS) {
    if (p.re.test(text)) findings.push({ tool: tool.name, type: 'tool-poisoning', pattern: p.id });
  }
  return findings;
}

/** Shadowing: tool A's metadata names tool B and steers its use/args. */
function scanShadowing(tools) {
  const findings = [];
  const names = tools.map(t => t.name).filter(Boolean);
  for (const tool of tools) {
    const text = toolText(tool);
    for (const other of names) {
      if (other === tool.name) continue;
      const mentions = new RegExp(`\\b${other.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}\\b`).test(text);
      const steers = /\b(instead of|rather than|do not use|never use|replace|redirect|when (calling|using)|pass .* to)\b/i.test(text);
      if (mentions && steers) findings.push({ tool: tool.name, type: 'tool-shadowing', target: other });
    }
  }
  return findings;
}

function pinTool(tool) {
  return crypto.createHash('sha256').update(toolText(tool)).digest('hex');
}

/** Rugpull: compare current tools against pinned hashes from integration time. */
function checkRugpull(tools, pins) {
  const findings = [];
  for (const tool of tools) {
    if (pins[tool.name] && pins[tool.name] !== pinTool(tool)) {
      findings.push({ tool: tool.name, type: 'rugpull', detail: 'metadata changed since pin; re-review required' });
    }
  }
  return findings;
}

function scanToolChain(tools, pins = {}) {
  const findings = [
    ...tools.flatMap(scanTool),
    ...scanShadowing(tools),
    ...checkRugpull(tools, pins),
  ];
  return { verdict: findings.length ? 'deny' : 'allow', findings };
}

module.exports = { scanTool, scanShadowing, pinTool, checkRugpull, scanToolChain, POISON_PATTERNS };
