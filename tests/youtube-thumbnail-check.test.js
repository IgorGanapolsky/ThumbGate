'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFileSync } = require('node:child_process');

const { checkYouTubeAsset, extractMinutesClaim } = require('../scripts/youtube-thumbnail-check');

const VALID = {
  width: 1280,
  height: 720,
  commandText: '$ git reset --hard HEAD~5',
  verdictText: 'DENIED',
  badgeText: 'BLOCKED IN 18ms · LOCAL',
  footerText: 'ThumbGate · Claude Code Guardrail',
  commandFontPx: 92,
  verdictFontPx: 152,
  contrastRatio: 17.4,
  mobilePreviewPath: '/tmp/thumb-mobile-320x180.png',
  title: 'How to set up ThumbGate in Claude Code and test it safely (3 min)',
  openingSlideText: 'About three minutes.',
  durationSec: 188,
  captionsText: '1\n00:00:00,000 --> 00:00:04,000\nHow to set up ThumbGate in Claude Code.\n',
};

test('valid 16:9 mobile-readable thumbnail and consistent metadata pass preflight', () => {
  const res = checkYouTubeAsset(VALID);
  assert.equal(res.ok, true, res.problems.join('; '));
  assert.equal(res.titleMin, 3);
  assert.equal(res.slideMin, 3);
});

test('catches small terminal font that fails the mobile squint test', () => {
  const res = checkYouTubeAsset({ ...VALID, commandFontPx: 28, verdictFontPx: 64 });
  assert.equal(res.ok, false);
  assert.ok(res.problems.some((p) => /commandFontPx/.test(p)));
  assert.ok(res.problems.some((p) => /verdictFontPx/.test(p)));
});

test('catches title vs opening-slide duration mismatch ("(3 min)" vs "About five minutes.")', () => {
  assert.equal(extractMinutesClaim('About five minutes.'), 5);
  assert.equal(extractMinutesClaim('Setup in Claude Code (3 min)'), 3);
  const res = checkYouTubeAsset({
    ...VALID,
    title: 'How to set up ThumbGate in Claude Code and test it safely (3 min)',
    openingSlideText: 'About five minutes.',
    durationSec: 188,
  });
  assert.equal(res.ok, false);
  assert.ok(res.problems.some((p) => /title claims 3 min but opening slide says 5 min/.test(p)));
});

test('catches YouTube ASR caption garbles ("clawed code" instead of "Claude Code")', () => {
  const res = checkYouTubeAsset({
    ...VALID,
    captionsText: '1\n00:00:00,000 --> 00:00:03,000\nToday we set up thumb gate inside clawed code.\n',
  });
  assert.equal(res.ok, false);
  assert.ok(res.problems.some((p) => /clawed code.*Claude Code/.test(p)));
  assert.ok(res.problems.some((p) => /thumb gate.*ThumbGate/.test(p)));
});

test('flags synthetic voice disclosure when requireHumanVoice is true', () => {
  const res = checkYouTubeAsset({
    ...VALID,
    requireHumanVoice: true,
    description: 'The narrator is a synthetic voice.',
  });
  assert.equal(res.ok, false);
  assert.ok(res.problems.some((p) => /synthetic narration/.test(p)));
});

test('render-youtube-thumbnail.py renders 1280x720 + 320x180 preview that passes youtube-thumbnail-check', (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tg-yt-thumb-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const outPng = path.join(dir, 'reset-hard.png');
  const script = path.join(__dirname, '..', 'scripts', 'render-demo-video', 'render-youtube-thumbnail.py');
  const raw = execFileSync('python3', [
    script,
    '--preset', 'reset-hard',
    '--out', outPng,
    '--title', 'How to set up ThumbGate in Claude Code and test it safely (3 min)',
    '--opening-slide', 'About three minutes.',
    '--duration-sec', '188',
  ], { encoding: 'utf8' });
  const parsed = JSON.parse(raw);
  assert.ok(fs.existsSync(outPng), '1280x720 PNG must exist');
  assert.ok(fs.existsSync(parsed.mobilePreviewPath), '320x180 mobile preview PNG must exist');
  const check = checkYouTubeAsset(JSON.parse(fs.readFileSync(parsed.manifestPath, 'utf8')));
  assert.equal(check.ok, true, check.problems.join('; '));
});
