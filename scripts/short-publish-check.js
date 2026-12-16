'use strict';

/**
 * short-publish-check.js
 *
 * Preflight for a ThumbGate YouTube Short. Run it on the Short's manifest JSON before the upload is
 * published; exit 1 means do not publish. It is a standalone check, not part of the gate engine, so
 * it never runs inside gate-check. Rules: docs/agents/youtube-shorts-rules.md.
 *
 *   node scripts/short-publish-check.js path/to/manifest.json
 *
 * Manifest fields: title, description, pinnedComment, hookCaption, hookAtSec, captions (true or a
 * .vtt/.srt path), visual (frame or screenshot path), phoneWidthScreenshot (path), durationSec.
 */

const fs = require('fs');

const OFF_BRAND_RE = /\b(?:dayglass|condo|tax[- ]deed|hermes|real estate|yolo|bird dog)\b/i;
const AGENT_RE = /\b(?:ai|agents?|claude|cursor|codex|copilot|gemini)\b/i;
const MISTAKE_RE = /(?:rm\s+-rf|drop\s+(?:database|table)|force[- ]push|git\s+push|reset\s+--hard|\.env|ssh|secret|credential|delet|wip(?:e|es)|destroy|leak|steal|exfil|overwr|truncate|curl\s*\|\s*sh|chmod|prod(?:uction)?\b|forgot|same mistake)/i;
const CTA_HOSTS = new Set(['thumbgate.ai', 'www.thumbgate.ai']);

// True only when a URL in the text has exactly a ThumbGate hostname (no user-info, no longer host).
function hasThumbGateLink(text) {
  const urls = String(text || '').match(/https?:\/\/[^\s<>"')]+/gi) || [];
  return urls.some((raw) => {
    try {
      const url = new URL(raw);
      return url.protocol === 'https:' && !url.username && !url.password && CTA_HOSTS.has(url.hostname.toLowerCase());
    } catch (_) {
      return false;
    }
  });
}
const MAX_TITLE = 70;
const MAX_HOOK_SECONDS = 1;
const MAX_DURATION = 60;

function present(value) {
  return typeof value === 'string' ? value.trim().length > 0 : Boolean(value);
}

/**
 * @param {object} manifest
 * @returns {{ok: boolean, problems: string[]}}
 */
function checkShort(manifest = {}) {
  const problems = [];
  const title = String(manifest.title || '').trim();
  const description = String(manifest.description || '');
  const all = `${title}\n${description}`;
  const viewerText = `${all}\n${manifest.hookCaption || ''}\n${manifest.pinnedComment || ''}`;

  if (!title) problems.push('title: missing');
  else {
    if (title.length > MAX_TITLE) problems.push(`title: ${title.length} chars, keep it under ${MAX_TITLE}`);
    if (!AGENT_RE.test(title) || !MISTAKE_RE.test(title)) {
      problems.push('title hook: name the agent and the concrete mistake it tried (for example "My AI agent tried rm -rf ~")');
    }
  }
  if (!/thumbgate/i.test(all)) problems.push('brand: ThumbGate must appear in the title or description');
  if (OFF_BRAND_RE.test(viewerText)) problems.push('brand: off-topic term found; the channel is ThumbGate only');
  if (!present(manifest.hookCaption)) problems.push('hook: hookCaption (on-screen text for the first second) is missing');
  else if (!(typeof manifest.hookAtSec === 'number' && Number.isFinite(manifest.hookAtSec) && manifest.hookAtSec >= 0 && manifest.hookAtSec <= MAX_HOOK_SECONDS)) problems.push(`hook: hookAtSec must be a number from 0 to ${MAX_HOOK_SECONDS}`);
  if (!present(manifest.captions)) problems.push('captions: burned-in captions or a caption file are required');
  if (!present(manifest.visual)) problems.push('visual: a frame or screenshot of the real output is required');
  if (!hasThumbGateLink(description)) problems.push('cta: the description needs a https://thumbgate.ai link');
  if (!hasThumbGateLink(manifest.pinnedComment)) problems.push('cta: the pinned comment needs a https://thumbgate.ai link');
  const duration = Number(manifest.durationSec);
  if (!(duration > 0 && duration <= MAX_DURATION)) problems.push(`length: durationSec must be between 1 and ${MAX_DURATION}`);
  if (!present(manifest.phoneWidthScreenshot)) problems.push('phone check: phoneWidthScreenshot (a phone-width capture) is missing');

  return { ok: problems.length === 0, problems };
}

function main(argv) {
  const file = argv[2];
  if (!file) {
    console.error('usage: node scripts/short-publish-check.js manifest.json');
    return 2;
  }
  let manifest;
  try {
    manifest = JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch (err) {
    console.error(`short-publish-check: cannot read ${file}: ${err.message}`);
    return 2;
  }
  const result = checkShort(manifest);
  if (result.ok) {
    console.log('short-publish-check: OK, safe to publish');
    return 0;
  }
  console.error('short-publish-check: do NOT publish yet');
  for (const problem of result.problems) console.error(`  - ${problem}`);
  return 1;
}

if (require.main === module) process.exit(main(process.argv));

module.exports = { checkShort };
