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
 * Optional layout check fields:
 *   layout: { width, height, topContentPct, bottomContentPct, rightContentPct, contentFillPct,
 *             terminalFontPx, hookFontPx }
 * Optional audio check fields:
 *   audio: { hasVoiceOrSfx, normalizedLufs }
 */

const fs = require('fs');

const OFF_BRAND_RE = /\b(?:dayglass|condo|tax[- ]deed|hermes|real estate|mac\s+yolo|bird dog)\b/i;
const AGENT_RE = /\b(?:ai|agents?|claude|cursor|codex|copilot|gemini)\b/i;
const MISTAKE_RE = /(?:rm\s+-rf|drop\s+(?:database|table)|force[- ]push|git\s+push|reset\s+--hard|\.env|ssh|secret|credential|delet|wip(?:e|es)|destroy|leak|steal|exfil|overwr|truncate|curl\s*\|\s*sh|chmod|prod(?:uction)?\b|forgot|same mistake)/i;
const DRY_RUN_FRAMING_RE = /\b(?:nothing executed|sample commands?|dry[- ]?run|synthetic test|test suite)\b/i;
const CTA_HOSTS = new Set(['thumbgate.ai', 'www.thumbgate.ai']);

const SAFE_ZONE = Object.freeze({
  minTopPct: 15,
  maxBottomPct: 75,
  maxRightPct: 85,
  minContentFillPct: 55,
  minTerminalFontPx: 32,
  minHookFontPx: 52,
});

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
  const hookCaption = String(manifest.hookCaption || '');
  const all = `${title}\n${description}`;
  const viewerText = `${all}\n${hookCaption}\n${manifest.pinnedComment || ''}`;

  if (!title) problems.push('title: missing');
  else {
    if (title.length > MAX_TITLE) problems.push(`title: ${title.length} chars, keep it under ${MAX_TITLE}`);
    if (!AGENT_RE.test(title) || !MISTAKE_RE.test(title)) {
      problems.push('title hook: name the agent and the concrete mistake it tried (for example "My AI agent tried rm -rf ~")');
    }
    if (DRY_RUN_FRAMING_RE.test(title)) {
      problems.push('title hook: avoid dry-run/sample-list framing ("nothing executed", "sample commands"); frame around the real near-disaster');
    }
  }
  if (DRY_RUN_FRAMING_RE.test(hookCaption)) {
    problems.push('hook: avoid dry-run/sample-list wording in hookCaption; lead with the concrete danger');
  }
  if (!/thumbgate/i.test(all)) problems.push('brand: ThumbGate must appear in the title or description');
  if (OFF_BRAND_RE.test(viewerText)) problems.push('brand: off-topic term found; the channel is ThumbGate only');
  if (!present(hookCaption)) problems.push('hook: hookCaption (on-screen text for the first second) is missing');
  else if (!(typeof manifest.hookAtSec === 'number' && Number.isFinite(manifest.hookAtSec) && manifest.hookAtSec >= 0 && manifest.hookAtSec <= MAX_HOOK_SECONDS)) problems.push(`hook: hookAtSec must be a number from 0 to ${MAX_HOOK_SECONDS}`);
  if (!present(manifest.captions)) problems.push('captions: burned-in captions or a caption file are required');
  if (!present(manifest.visual)) problems.push('visual: a frame or screenshot of the real output is required');
  if (!hasThumbGateLink(description)) problems.push('cta: the description needs a https://thumbgate.ai link');
  if (!hasThumbGateLink(manifest.pinnedComment)) problems.push('cta: the pinned comment needs a https://thumbgate.ai link');
  const duration = Number(manifest.durationSec);
  if (!(duration > 0 && duration <= MAX_DURATION)) problems.push(`length: durationSec must be between 1 and ${MAX_DURATION}`);
  if (!present(manifest.phoneWidthScreenshot)) problems.push('phone check: phoneWidthScreenshot (a phone-width capture) is missing');

  if (manifest.layout && typeof manifest.layout === 'object') {
    const l = manifest.layout;
    if (typeof l.width === 'number' && typeof l.height === 'number' && l.height <= l.width) {
      problems.push(`layout: Shorts must be vertical 9:16 (got ${l.width}x${l.height})`);
    }
    if (typeof l.topContentPct === 'number' && l.topContentPct < SAFE_ZONE.minTopPct) {
      problems.push(`safe zone: topContentPct ${l.topContentPct}% collides with YouTube top controls (must be >= ${SAFE_ZONE.minTopPct}%)`);
    }
    if (typeof l.bottomContentPct === 'number' && l.bottomContentPct > SAFE_ZONE.maxBottomPct) {
      problems.push(`safe zone: bottomContentPct ${l.bottomContentPct}% collides with YouTube bottom title/UI (must be <= ${SAFE_ZONE.maxBottomPct}%)`);
    }
    if (typeof l.rightContentPct === 'number' && l.rightContentPct > SAFE_ZONE.maxRightPct) {
      problems.push(`safe zone: rightContentPct ${l.rightContentPct}% collides with YouTube right-rail buttons (must be <= ${SAFE_ZONE.maxRightPct}%)`);
    }
    if (typeof l.contentFillPct === 'number' && l.contentFillPct < SAFE_ZONE.minContentFillPct) {
      problems.push(`layout: contentFillPct ${l.contentFillPct}% leaves too much dead space (must be >= ${SAFE_ZONE.minContentFillPct}%)`);
    }
    if (typeof l.terminalFontPx === 'number' && l.terminalFontPx < SAFE_ZONE.minTerminalFontPx) {
      problems.push(`readability: terminalFontPx ${l.terminalFontPx}px is too small on mobile (must be >= ${SAFE_ZONE.minTerminalFontPx}px)`);
    }
    if (typeof l.hookFontPx === 'number' && l.hookFontPx < SAFE_ZONE.minHookFontPx) {
      problems.push(`readability: hookFontPx ${l.hookFontPx}px is too small for first-second retention (must be >= ${SAFE_ZONE.minHookFontPx}px)`);
    }
  }

  if (manifest.audio && typeof manifest.audio === 'object') {
    if (!manifest.audio.hasVoiceOrSfx) {
      problems.push('audio: Shorts need a voiceover or punchy sound-design hook (silent static terminals underperform)');
    }
    if (manifest.audio.voiceSource === 'synthetic') {
      problems.push('audio: synthetic narration triggers automated-content suppression; pass a real human recording (--voice-file) before publishing');
    }
    if (typeof manifest.audio.normalizedLufs === 'number' && (manifest.audio.normalizedLufs > -11 || manifest.audio.normalizedLufs < -19)) {
      problems.push(`audio: normalizedLufs ${manifest.audio.normalizedLufs} outside target -14 LUFS window (-19 to -11)`);
    }
  }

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

module.exports = { checkShort, SAFE_ZONE };
