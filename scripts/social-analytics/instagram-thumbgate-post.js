#!/usr/bin/env node
'use strict';

/**
 * instagram-thumbgate-post.js
 * Posts ThumbGate Instagram card and caption via Zernio API.
 *
 * Usage:
 *   node instagram-thumbgate-post.js [--image-path=path/to/image.png]
 */

const path = require('path');

function buildInstagramCaption(guideUrl = 'https://thumbgate.ai/install') {
  return `Would Claude Code stop before a force push on your shared branch?

Test the rule locally. Feed a proposed force push to thumbgate gate-check as JSON. Git never runs.

Expected result with the default rules
[GATE:force-push] Force push blocked.

Get the ThumbGate CLI and connect the Claude Code hook
${guideUrl}

#AIAgents #DeveloperTools #ClaudeCode #ThumbGate`;
}

const THUMBGATE_CAPTION = buildInstagramCaption();

function getBlockedReasons(result) {
  if (!result || !Array.isArray(result.reasons)) {
    return [];
  }

  return result.reasons.map((reason) => reason.reason || reason.id || String(reason));
}

function isDuplicateContentBlock(result) {
  return getBlockedReasons(result).includes('duplicate_content_all_platforms');
}

async function postThumbGateToInstagram(options = {}) {
  // Keep offline caption previews independent of publisher configuration.
  const {
    publishPost,
    schedulePost,
    getConnectedAccounts,
    uploadLocalMedia,
  } = require('./publishers/zernio');
  const caption = String(options.caption || THUMBGATE_CAPTION).trim();
  const imagePath = options.imagePath ? path.resolve(options.imagePath) : '';
  const schedule = String(options.schedule || '').trim();
  const timezone = String(options.timezone || 'America/New_York').trim() || 'America/New_York';

  try {
    console.log('[instagram] Fetching Zernio connected accounts...');
    const accounts = await getConnectedAccounts();

    // Find Instagram account
    const instagramAccount = accounts.find((a) => a.platform === 'instagram');
    if (!instagramAccount) {
      throw new Error('No Instagram account found in Zernio. Please connect Instagram first.');
    }

    console.log(`[instagram] Found Instagram account: ${instagramAccount.accountId}`);

    const platforms = [
      {
        platform: 'instagram',
        accountId: instagramAccount.accountId,
      },
    ];

    if (!imagePath) {
      throw new Error('Instagram posts require an imagePath because Zernio requires media content for Instagram posts.');
    }

    console.log(`[instagram] Uploading Instagram media from ${imagePath}...`);
    const mediaItem = await uploadLocalMedia(imagePath);

    const publishOptions = {
      mediaItems: [mediaItem],
      utm: options.utm,
    };

    let result;
    if (schedule) {
      console.log(`[instagram] Scheduling Instagram post for ${schedule} (${timezone})...`);
      result = await schedulePost(caption, platforms, schedule, timezone, publishOptions);
    } else {
      console.log('[instagram] Publishing ThumbGate caption to Instagram...');
      result = await publishPost(caption, platforms, publishOptions);
    }
    if (result && result.blocked) {
      if (isDuplicateContentBlock(result)) {
        console.log('✅ Instagram post skipped: duplicate content already published within the configured window.');
        return {
          ...result,
          success: true,
          skipped: true,
          skipReason: 'duplicate_content_all_platforms',
        };
      }

      const reasons = getBlockedReasons(result).join(', ') || 'quality gate blocked the caption';
      throw new Error(`Instagram post blocked: ${reasons}`);
    }

    if (schedule) {
      console.log('✅ Instagram post scheduled successfully!');
    } else {
      console.log('✅ Post published successfully!');
    }
    console.log(`Post ID: ${result.id || result.data?.id || 'unknown'}`);
    return result;
  } catch (err) {
    console.error(`❌ Failed to post to Instagram: ${err.message}`);
    throw err;
  }
}

// CLI execution
if (require.main === module) {
  const args = process.argv.slice(2);
  const imageArg = args.find((arg) => arg.startsWith('--image-path='));
  const imagePath = imageArg ? imageArg.slice('--image-path='.length) : '';

  (async () => {
    try {
      await postThumbGateToInstagram({ imagePath });
      process.exit(0);
    } catch (err) {
      process.exit(1);
    }
  })();
}

module.exports = {
  buildInstagramCaption,
  postThumbGateToInstagram,
  THUMBGATE_CAPTION,
  getBlockedReasons,
  isDuplicateContentBlock,
};
