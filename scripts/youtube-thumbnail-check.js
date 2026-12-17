'use strict';

/**
 * youtube-thumbnail-check.js
 *
 * Preflight QA validator for ThumbGate 16:9 YouTube videos, thumbnails, opening slides,
 * and captions. Codifies the 4 findings from the @thumbgateai 62/100 audit:
 *   1. Mobile squint-test legibility (1280x720, commandFontPx >= 72, verdictFontPx >= 110,
 *      contrastRatio >= 7.0, 320x180 mobile preview rendered).
 *   2. Title vs. opening-slide duration consistency (e.g. catches "(3 min)" title paired
 *      with "About five minutes." on the opening slide).
 *   3. Caption / transcript ASR hygiene (catches "clawed code" -> "Claude Code" and
 *      "thumb gate" -> "ThumbGate" mis-transcriptions).
 *   4. Human-voice check when `requireHumanVoice: true` (flags synthetic-voice disclosure).
 *
 * Usage:
 *   node scripts/youtube-thumbnail-check.js path/to/manifest.json
 */

const fs = require('fs');

const OFF_BRAND_RE = /\b(?:dayglass|condo|tax[- ]deed|hermes|real estate|mac\s+yolo|bird dog)\b/i;
const ASR_GARBLES = [
  { pattern: /\b(?:clawed|claud|clod|cloud)\s+code\b/i, expected: 'Claude Code' },
  { pattern: /\b(?:thumb\s+gate|thumgate|some\s+gate)\b/i, expected: 'ThumbGate' },
];
const SYNTHETIC_DISCLOSURE_RE = /\b(?:synthetic\s+voice|ai[- ]generated\s+voice|text[- ]to[- ]speech|tts\s+narrator)\b/i;

const NUMBER_WORDS = {
  one: 1, two: 2, three: 3, four: 4, five: 5,
  six: 6, seven: 7, eight: 8, nine: 9, ten: 10,
};

const THUMBNAIL_BUDGET = Object.freeze({
  width: 1280,
  height: 720,
  minCommandFontPx: 72,
  minVerdictFontPx: 110,
  minContrastRatio: 7.0,
  maxDurationMismatchMin: 1.0,
});

function extractMinutesClaim(text) {
  const raw = String(text || '');
  const numeric = raw.match(/\b(\d+(?:\.\d+)?)\s*(?:-|\s)?(?:min(?:ute)?s?)\b/i);
  if (numeric) return Number(numeric[1]);
  const word = raw.match(/\b(one|two|three|four|five|six|seven|eight|nine|ten)\s+minutes?\b/i);
  if (word) return NUMBER_WORDS[word[1].toLowerCase()];
  return null;
}

function readCaptionText(manifest) {
  if (typeof manifest.captionsText === 'string' && manifest.captionsText.trim()) {
    return manifest.captionsText;
  }
  if (typeof manifest.captionsPath === 'string' && manifest.captionsPath.trim()) {
    try {
      return fs.readFileSync(manifest.captionsPath, 'utf8');
    } catch {
      return '';
    }
  }
  return '';
}

function checkYouTubeAsset(manifest = {}) {
  const problems = [];
  const allText = [
    manifest.title,
    manifest.description,
    manifest.commandText,
    manifest.verdictText,
    manifest.badgeText,
    manifest.footerText,
    manifest.openingSlideText,
  ].filter(Boolean).join('\n');

  if (OFF_BRAND_RE.test(allText)) {
    problems.push('brand: off-topic product term detected; @thumbgateai is ThumbGate only');
  }

  // 1. 16:9 Thumbnail dimensions & mobile squint-test typography
  if (manifest.width !== THUMBNAIL_BUDGET.width || manifest.height !== THUMBNAIL_BUDGET.height) {
    problems.push(`dimensions: expected ${THUMBNAIL_BUDGET.width}x${THUMBNAIL_BUDGET.height}, got ${manifest.width || 0}x${manifest.height || 0}`);
  }
  if (!(typeof manifest.commandFontPx === 'number' && manifest.commandFontPx >= THUMBNAIL_BUDGET.minCommandFontPx)) {
    problems.push(`squint test: commandFontPx ${manifest.commandFontPx || 0}px is too small on mobile (require >= ${THUMBNAIL_BUDGET.minCommandFontPx}px)`);
  }
  if (!(typeof manifest.verdictFontPx === 'number' && manifest.verdictFontPx >= THUMBNAIL_BUDGET.minVerdictFontPx)) {
    problems.push(`squint test: verdictFontPx ${manifest.verdictFontPx || 0}px is too small on mobile (require >= ${THUMBNAIL_BUDGET.minVerdictFontPx}px)`);
  }
  if (!(typeof manifest.contrastRatio === 'number' && manifest.contrastRatio >= THUMBNAIL_BUDGET.minContrastRatio)) {
    problems.push(`contrast: contrastRatio ${manifest.contrastRatio || 0} is below WCAG AAA target (>= ${THUMBNAIL_BUDGET.minContrastRatio})`);
  }
  if (!manifest.mobilePreviewPath || !String(manifest.mobilePreviewPath).trim()) {
    problems.push('squint test: mobilePreviewPath (320x180 phone-width preview) is missing');
  }

  // 2. Title vs. opening-slide and actual duration consistency
  const titleMin = extractMinutesClaim(manifest.title);
  const slideMin = extractMinutesClaim(manifest.openingSlideText);
  if (titleMin !== null && slideMin !== null && Math.abs(titleMin - slideMin) > THUMBNAIL_BUDGET.maxDurationMismatchMin) {
    problems.push(`consistency: title claims ${titleMin} min but opening slide says ${slideMin} min ("${String(manifest.openingSlideText).trim()}")`);
  }
  if (typeof manifest.durationSec === 'number' && manifest.durationSec > 0) {
    const actualMin = manifest.durationSec / 60;
    if (titleMin !== null && Math.abs(titleMin - actualMin) > THUMBNAIL_BUDGET.maxDurationMismatchMin) {
      problems.push(`consistency: title claims ${titleMin} min but video runtime is ${actualMin.toFixed(1)} min (${manifest.durationSec}s)`);
    }
    if (slideMin !== null && Math.abs(slideMin - actualMin) > THUMBNAIL_BUDGET.maxDurationMismatchMin) {
      problems.push(`consistency: opening slide claims ${slideMin} min but video runtime is ${actualMin.toFixed(1)} min (${manifest.durationSec}s)`);
    }
  }

  // 3. Caption / transcript ASR hygiene
  const captions = readCaptionText(manifest);
  if (captions) {
    for (const rule of ASR_GARBLES) {
      const hit = captions.match(rule.pattern);
      if (hit) {
        problems.push(`captions: ASR garble "${hit[0]}" found; upload corrected .srt/.vtt using "${rule.expected}"`);
      }
    }
  }

  // 4. Optional human-voice enforcement
  if (manifest.requireHumanVoice === true) {
    const desc = String(manifest.description || '');
    if (manifest.voiceSource === 'synthetic' || SYNTHETIC_DISCLOSURE_RE.test(desc)) {
      problems.push('voice: synthetic narration detected; record real founder voiceover for higher retention and trust');
    }
  }

  return { ok: problems.length === 0, problems, titleMin, slideMin };
}

function main(argv) {
  const file = argv[2];
  if (!file) {
    console.error('usage: node scripts/youtube-thumbnail-check.js manifest.json');
    return 2;
  }
  let manifest;
  try {
    manifest = JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch (err) {
    console.error(`youtube-thumbnail-check: cannot read ${file}: ${err.message}`);
    return 2;
  }
  const res = checkYouTubeAsset(manifest);
  if (res.ok) {
    console.log('youtube-thumbnail-check: OK');
    return 0;
  }
  console.error('youtube-thumbnail-check: fix before upload');
  for (const p of res.problems) console.error(`  - ${p}`);
  return 1;
}

if (require.main === module) process.exit(main(process.argv));

module.exports = { checkYouTubeAsset, extractMinutesClaim, THUMBNAIL_BUDGET };
