'use strict';

const { describe, it, beforeEach, afterEach } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const {
  publishInstagramThumbGate,
} = require('../scripts/social-analytics/publish-instagram-thumbgate');
const {
  getBlockedReasons,
  isDuplicateContentBlock,
} = require('../scripts/social-analytics/instagram-thumbgate-post');

let testImagePath;

let sharpAvailable = false;
try { require('sharp'); sharpAvailable = true; } catch {}

it('should classify Zernio duplicate-content blocks as safe skips', () => {
  const result = {
    blocked: true,
    reasons: [{ reason: 'duplicate_content_all_platforms' }],
  };

  assert.deepEqual(getBlockedReasons(result), ['duplicate_content_all_platforms']);
  assert.equal(isDuplicateContentBlock(result), true);
});

describe('Publish Instagram ThumbGate', { skip: !sharpAvailable ? 'sharp not installed' : false }, () => {
  let tmpDedupPath;
  beforeEach(() => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'publish-instagram-'));
    testImagePath = path.join(tmp, 'card.png');
    tmpDedupPath = path.join(tmp, 'dedup.json');
    process.env.THUMBGATE_DEDUP_LOG_PATH = tmpDedupPath;
  });
  afterEach(() => {
    delete process.env.THUMBGATE_DEDUP_LOG_PATH;
    fs.rmSync(path.dirname(testImagePath), { recursive: true, force: true });
  });

  it('renders each campaign card offline and preserves the default launch card', async () => {
    const { buildCampaignEntries } = require('../scripts/social-analytics/publish-thumbgate-launch');
    const campaign = buildCampaignEntries().filter(entry => entry.posts.instagram).map(entry => entry.slug);
    const variants = new Set(['launch', 'warning', 'setup', ...campaign]);
    const images = new Set();
    const render = async (cardVariant) => {
      const result = await publishInstagramThumbGate({ imageOnly: true, imagePath: testImagePath, cardVariant });
      assert.equal(result.imagePath, testImagePath);
      const png = fs.readFileSync(result.imagePath);
      assert.ok(png.length > 1000);
      const { format, width, height } = await require('sharp')(png).metadata();
      assert.deepEqual([format, width, height], ['png', 1080, 1080]);
      return png.toString('base64');
    };
    const defaultImage = await render();
    for (const variant of variants) {
      const image = await render(variant);
      if (variant === 'launch') assert.equal(image, defaultImage, 'default is the launch card');
      assert.ok(!images.has(image), 'distinct artwork for ' + variant);
      images.add(image);
    }
    assert.ok(images.size >= 6);
    await assert.rejects(publishInstagramThumbGate({
      imageOnly: true, imagePath: testImagePath, cardVariant: 'unknown',
    }), /Unknown Instagram card variant/);
  });

  it('should post to Instagram when fully configured', async (t) => {
    // Skip if Zernio not configured
    if (!process.env.ZERNIO_API_KEY) {
      t.skip('ZERNIO_API_KEY not set');
      return;
    }

    try {
      const result = await publishInstagramThumbGate({
        imagePath: testImagePath,
      });

      assert.ok(result.success === true, 'Should return success flag');
      assert.ok(result.postId, 'Should return postId');
      assert.ok(result.imagePath, 'Should return imagePath');

      console.log(`✅ Complete workflow succeeded`);
      console.log(`   Image: ${result.imagePath}`);
      console.log(`   Post ID: ${result.postId}`);
    } catch (err) {
      const isQuota = err.code === 'ZERNIO_POST_LIMIT_REACHED' || err.message?.includes('Post limit reached');
      const isNetwork = err.message?.includes('fetch failed') || err.code === 'UND_ERR_CONNECT_TIMEOUT' || err.code === 'ENOTFOUND' || err.code === 'ETIMEDOUT' || err.name === 'TypeError';
      if (isQuota || isNetwork) {
        t.skip(`Zernio API issue: ${err.message} - skipping integration test`);
      } else {
        throw err;
      }
    }
  });

  it('should support post-only mode', async (t) => {
    // Skip if Zernio not configured
    if (!process.env.ZERNIO_API_KEY) {
      t.skip('ZERNIO_API_KEY not set');
      return;
    }

    await publishInstagramThumbGate({
      imageOnly: true,
      imagePath: testImagePath,
    });

    try {
      const result = await publishInstagramThumbGate({
        postOnly: true,
        imagePath: testImagePath,
      });

      assert.ok(result.success === true, 'Should return success flag');
      assert.ok(result.postId, 'Should return postId');
      assert.equal(result.imagePath, undefined, 'Should not return imagePath in post-only mode');

      console.log(`✅ Post-only mode succeeded`);
      console.log(`   Post ID: ${result.postId}`);
    } catch (err) {
      const isQuota = err.code === 'ZERNIO_POST_LIMIT_REACHED' || err.message?.includes('Post limit reached');
      const isNetwork = err.message?.includes('fetch failed') || err.code === 'UND_ERR_CONNECT_TIMEOUT' || err.code === 'ENOTFOUND' || err.code === 'ETIMEDOUT' || err.name === 'TypeError';
      if (isQuota || isNetwork) {
        t.skip(`Zernio API issue: ${err.message} - skipping integration test`);
      } else {
        throw err;
      }
    }
  });

});
