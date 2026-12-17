'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { checkShort } = require('../scripts/short-publish-check');

const good = {
  title: 'My AI agent tried rm -rf ~. ThumbGate blocked it #shorts',
  description: 'ThumbGate blocks it before your agent runs it. Free: https://thumbgate.ai/?utm_source=youtube',
  pinnedComment: 'Try it free: https://thumbgate.ai',
  hookCaption: 'My AI agent tried to wipe my home folder',
  hookAtSec: 0.5,
  captions: true,
  visual: 'frames/hook.png',
  phoneWidthScreenshot: 'checks/phone.png',
  durationSec: 25,
};

test('a complete ThumbGate Short passes', () => {
  assert.deepEqual(checkShort(good), { ok: true, problems: [] });
});

test('each missing piece is reported', () => {
  const bad = { ...good, captions: false, visual: '', pinnedComment: '', phoneWidthScreenshot: '' };
  const { ok, problems } = checkShort(bad);
  assert.equal(ok, false);
  for (const word of ['captions', 'visual', 'pinned comment', 'phone check']) {
    assert.ok(problems.some((p) => p.includes(word)), word);
  }
});

test('a generic title has no hook', () => {
  const { problems } = checkShort({ ...good, title: 'ThumbGate: stop repeating mistakes' });
  assert.ok(problems.some((p) => p.startsWith('title hook')));
});

test('off-brand content is rejected', () => {
  const { problems } = checkShort({ ...good, description: `${good.description} Dayglass for Mac` });
  assert.ok(problems.some((p) => p.startsWith('brand: off-topic')));
});

test('a late hook and a long video fail', () => {
  const { problems } = checkShort({ ...good, hookAtSec: 3, durationSec: 90 });
  assert.ok(problems.some((p) => p.startsWith('hook:')));
  assert.ok(problems.some((p) => p.startsWith('length:')));
});

test('look-alike CTA hosts do not count', () => {
  for (const bad of ['https://thumbgate.ai.example.com', 'https://thumbgate.ai@example.com', 'http://thumbgate.ai']) {
    const { problems } = checkShort({ ...good, description: `ThumbGate ${bad}`, pinnedComment: bad });
    assert.ok(problems.some((p) => p.startsWith('cta:')), bad);
  }
});

test('hookAtSec must be an explicit number from 0 to 1', () => {
  for (const bad of [null, '', -1, 'abc', undefined]) {
    const { problems } = checkShort({ ...good, hookAtSec: bad });
    assert.ok(problems.some((p) => p.startsWith('hook:')), String(bad));
  }
  assert.equal(checkShort({ ...good, hookAtSec: 0 }).ok, true);
});

test('off-brand text in the hook caption or pinned comment is rejected', () => {
  assert.equal(checkShort({ ...good, hookCaption: 'Try Dayglass for Mac' }).ok, false);
  assert.equal(checkShort({ ...good, pinnedComment: 'https://thumbgate.ai and Dayglass' }).ok, false);
});

test('dry-run and sample-list framing in title or hookCaption is rejected', () => {
  const r1 = checkShort({ ...good, title: '32 sample commands, nothing executed: what ThumbGate blocks' });
  assert.equal(r1.ok, false);
  assert.ok(r1.problems.some((p) => p.includes('dry-run')));

  const r2 = checkShort({ ...good, hookCaption: 'Dry-run test suite of 32 sample commands' });
  assert.equal(r2.ok, false);
  assert.ok(r2.problems.some((p) => p.includes('dry-run')));
});

test('9:16 mobile safe zone, content fill, font size, and audio checks catch mv1tuiTfN94 defects', () => {
  const brokenLayout = {
    ...good,
    layout: {
      width: 1080,
      height: 1920,
      topContentPct: 5,
      bottomContentPct: 82,
      rightContentPct: 95,
      contentFillPct: 25,
      terminalFontPx: 18,
      hookFontPx: 32,
    },
    audio: { hasVoiceOrSfx: false, normalizedLufs: -28 },
  };
  const { ok, problems } = checkShort(brokenLayout);
  assert.equal(ok, false);
  for (const needle of ['topContentPct', 'bottomContentPct', 'rightContentPct', 'contentFillPct', 'terminalFontPx', 'hookFontPx', 'audio: Shorts need', 'normalizedLufs']) {
    assert.ok(problems.some((p) => p.includes(needle)), `Expected problem mentioning ${needle}, got: ${problems.join('; ')}`);
  }

  const viralV5 = {
    ...good,
    title: 'My AI agent tried to leak my .env file (blocked in 18ms)',
    hookCaption: 'MY AI AGENT TRIED TO LEAK MY .env FILE',
    layout: {
      width: 1080,
      height: 1920,
      topContentPct: 16,
      bottomContentPct: 74,
      rightContentPct: 84,
      contentFillPct: 72,
      terminalFontPx: 36,
      hookFontPx: 66,
    },
    audio: { hasVoiceOrSfx: true, voiceSource: 'human', normalizedLufs: -14 },
  };
  assert.deepEqual(checkShort(viralV5), { ok: true, problems: [] });

  const synthVoice = checkShort({ ...viralV5, audio: { hasVoiceOrSfx: true, voiceSource: 'synthetic', normalizedLufs: -14 } });
  assert.equal(synthVoice.ok, false);
  assert.ok(synthVoice.problems.some((p) => p.includes('synthetic narration')));
});
