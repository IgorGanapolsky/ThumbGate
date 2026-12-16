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
