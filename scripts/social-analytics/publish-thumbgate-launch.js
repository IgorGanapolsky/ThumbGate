#!/usr/bin/env node
'use strict';

const { buildUTMLink } = require('./utm');
const { buildInstagramCaption } = require('./instagram-thumbgate-post');
const { resolveHostedBillingConfig } = require('../hosted-config');
const {
  buildDiagnosticBuyerUrl,
  buildSprintBuyerUrl,
} = require('../buyer-paths');
const fs = require('node:fs');
const path = require('node:path');

const APP_ORIGIN = resolveHostedBillingConfig({
  requestOrigin: 'https://thumbgate.ai',
}).appOrigin;
const DEFAULT_TIMEZONE = 'America/New_York';
const LAUNCH_CAMPAIGN = 'first_customer_push';
const OPERATOR_LAB_CAMPAIGN = 'operator_lab_launch';
const PAID_SPRINT_CAMPAIGN = 'paid_workflow_sprint';
const VOICE_AGENT_DIAGNOSTIC_CAMPAIGN = 'voice_agent_reliability_diagnostic';
const LATEST_RELEASE_CAMPAIGN = 'thumbgate_1_28_0_release';
const LATEST_RELEASE_VERSION = '1.28.0';
const LATEST_RELEASE_URL = `https://github.com/IgorGanapolsky/ThumbGate/releases/tag/v${LATEST_RELEASE_VERSION}`;
const SKOOL_OPERATOR_LAB_URL = 'https://www.skool.com/thumbgate-operator-lab-6000';
const DIAGNOSTIC_CHECKOUT_URL = buildDiagnosticBuyerUrl();
const PAID_SPRINT_DIAGNOSTIC_PAYMENT_URL = buildDiagnosticBuyerUrl();
const PAID_SPRINT_IMPLEMENTATION_PAYMENT_URL = buildSprintBuyerUrl();
const DEFAULT_LAUNCH_PLATFORMS = ['twitter', 'linkedin', 'instagram'];
const DEFAULT_OPERATOR_LAB_PLATFORMS = ['linkedin', 'instagram', 'threads', 'bluesky', 'reddit', 'youtube'];

const REPO_ROOT = path.resolve(__dirname, '..', '..');
const OPERATOR_LAB_MEDIA = {
  landscape: path.join(REPO_ROOT, 'docs', 'marketing', 'assets', 'thumbgate-skool-cover-1084x576.png'),
  square: path.join(REPO_ROOT, 'docs', 'marketing', 'assets', 'thumbgate-skool-icon-128x128.png'),
};
const LATEST_RELEASE_MEDIA = {
  square: path.join(REPO_ROOT, 'public', 'assets', 'thumbgate-1-28-0-release.png'),
};

function resolveOperatorLabMediaPlan(platform) {
  const normalized = String(platform || '').trim().toLowerCase();
  if (normalized === 'instagram') return [OPERATOR_LAB_MEDIA.square];
  return [OPERATOR_LAB_MEDIA.landscape];
}

function resolveLatestReleaseMediaPlan(platform) {
  const normalized = String(platform || '').trim().toLowerCase();
  return ['instagram', 'youtube'].includes(normalized) ? [LATEST_RELEASE_MEDIA.square] : [];
}

function resolveOfferMediaPlan(offer, platform) {
  if (offer === 'operator-lab') {
    return resolveOperatorLabMediaPlan(platform);
  }
  if (offer === 'release-1.28.0') {
    return resolveLatestReleaseMediaPlan(platform);
  }
  return [];
}

function describeMediaPlan(paths = []) {
  return paths.map((p) => ({
    path: p,
    exists: fs.existsSync(p),
  }));
}

const OPERATOR_LAB_POSTS = {
  twitter: 'Agent editing generated files? Pair a generated file with its source. Bring both examples to ThumbGate Operator Lab.',
  linkedin: 'Your agent edits a generated file. The next build overwrites the fix.\n\nAt ThumbGate Operator Lab, bring two example paths. A rule should flag edits to generated files and leave the source template alone.\n\nJoin the free group',
  instagram: 'Ever lost an agent’s fix on the next build?\n\nGenerated file → flag the edit\nSource template → allow the edit\n\nBring a redacted example to ThumbGate Operator Lab',
  reddit: 'An agent fixes a typo in a generated file. One rebuild later, the typo is back.\n\nI run ThumbGate Operator Lab. We use a pair of paths like `generated/page.html` and `src/page.html` to check whether a rule flags the right edit.\n\nBring a stripped-down example to the free group',
  youtube: 'Agent edits keep disappearing on rebuild? Test a rule against two files. It should flag the generated page and let the template edit through.\n\nJoin ThumbGate Operator Lab',
  tiktok: 'An agent fixes the generated page. The next build erases the fix.\n\nTest two paths. Flag the output. Allow the source.\n\nJoin ThumbGate Operator Lab',
};

// The quoted command is input data for gate-check. The shell never invokes Git.
const REPLAY = `echo '{"tool_name":"Bash","tool_input":{"command":"git push --force"}}' | thumbgate gate-check`;
const EXPECTED = 'With the default rules, look for [GATE:force-push] Force push blocked.';

// Keep the slugs stable for campaign receipts. Each example links to its own next step.
const CAMPAIGN_POSTS = [
  {
    slug: 'proof_pack',
    path: '/install',
    posts: {
      twitter: 'Shared branch? Try two JSON inputs with thumbgate gate-check. Expect git status to pass and a force push to be blocked. Get the ThumbGate CLI',
      linkedin: `Your teammate just merged a fix. Would the default force-push rule protect it?\n\nWith the ThumbGate CLI installed, pass this example as text. Git never runs.\n\n${REPLAY}\n\n${EXPECTED} Replace the command inside the JSON with git status and the check should allow it.\n\nGet the CLI`,
      instagram: 'Two proposed commands. Neither runs during the check.\n\nDefault results with thumbgate gate-check\ngit status → allowed\nForce push → blocked\n\nGet the ThumbGate CLI',
      tiktok: 'Can an agent rewrite your branch?\n\nSend JSON to thumbgate gate-check.\ngit status → allowed\nForce push → blocked\n\nGet the ThumbGate CLI',
      youtube: `Check a proposed push without touching the remote. The ThumbGate CLI reads this JSON as data.\n\n${REPLAY}\n\n${EXPECTED} For a second test, replace the command in the JSON with git status. It should pass.\n\nGet the CLI`,
    },
  },
  {
    slug: 'free_local',
    path: '/host-matrix',
    posts: {
      twitter: 'Does your agent support hooks? ThumbGate can block a force push in Claude Code. MCP-only clients get advice. Check your host',
      linkedin: 'Moving a repo from Claude Code to another coding agent? Check what happens to your force-push rule.\n\nClaude Code calls the ThumbGate hook locally before a shell command runs. The default rule can deny the push. In an MCP-only client, ThumbGate can give advice and the agent can still proceed.\n\nCheck support for your agent',
      instagram: 'Switching coding agents? A force push can get two different answers.\n\nClaude Code + ThumbGate hook → blocked\nMCP alone → advisory\n\nFind your agent in the support table',
      tiktok: 'Will a force push go through?\n\nClaude Code + ThumbGate hook → blocked\nMCP alone → advisory\n\nCheck your agent',
      youtube: 'Moving from Claude Code to an MCP-only client? The local ThumbGate hook can deny a force push before Git runs. An MCP-only client gets advice and can still proceed.\n\nLook up your agent',
    },
  },
  {
    slug: 'checkout_path',
    path: '/pricing',
    posts: {
      twitter: 'Added a fourth learned rule? ThumbGate Free saves it and keeps three active. Pro keeps all four active. Compare plans',
      linkedin: 'You saved a fourth correction for your coding agent. Will it warn you on the next match?\n\nThumbGate Free keeps the first three learned rules active and saves the fourth as inactive. Pro keeps all four active. Learned rules warn by default, so the command can still run.\n\nCompare learned rule limits',
      instagram: 'You saved four learned rules in ThumbGate. Which ones can warn you?\n\nFree → first three active\nPro → all four active\n\nCompare plans',
      tiktok: 'Four corrections saved in ThumbGate. How many can warn you?\n\nFree → three active\nPro → all four active\n\nCompare plans',
      youtube: 'What happens when you add a fourth learned rule? ThumbGate Free saves it as inactive. Pro keeps it active alongside the first three. Learned rules warn by default.\n\nCompare rule limits',
    },
  },
];

function parseArgs(argv = []) {
  const options = {
    dryRun: false,
    platforms: [],
    schedule: '',
    timezone: DEFAULT_TIMEZONE,
    offer: 'launch',
  };

  for (let index = 0; index < argv.length; index += 1) {
    const token = argv[index];
    if (token === '--dry-run') {
      options.dryRun = true;
      continue;
    }

    if (token.startsWith('--platforms=')) {
      options.platforms = token
        .slice('--platforms='.length)
        .split(',')
        .map((platform) => platform.trim())
        .filter(Boolean);
      continue;
    }

    if (token === '--platforms' && argv[index + 1]) {
      options.platforms = String(argv[index + 1])
        .split(',')
        .map((platform) => platform.trim())
        .filter(Boolean);
      index += 1;
      continue;
    }

    if (token.startsWith('--schedule=')) {
      options.schedule = token.slice('--schedule='.length).trim();
      continue;
    }

    if (token === '--schedule' && argv[index + 1]) {
      options.schedule = String(argv[index + 1]).trim();
      index += 1;
      continue;
    }

    if (token.startsWith('--timezone=')) {
      options.timezone = token.slice('--timezone='.length).trim() || DEFAULT_TIMEZONE;
      continue;
    }

    if (token === '--timezone' && argv[index + 1]) {
      options.timezone = String(argv[index + 1]).trim() || DEFAULT_TIMEZONE;
      index += 1;
      continue;
    }

    if (token.startsWith('--offer=')) {
      options.offer = token.slice('--offer='.length).trim() || 'launch';
      continue;
    }

    if (token === '--offer' && argv[index + 1]) {
      options.offer = String(argv[index + 1]).trim() || 'launch';
      index += 1;
    }
  }

  return options;
}

function buildLandingUrl(platform, content, pathname = '/') {
  return buildUTMLink(`${APP_ORIGIN}${pathname}`, {
    source: platform,
    medium: 'organic_social',
    campaign: LAUNCH_CAMPAIGN,
    content,
  });
}

function buildOperatorLabUrl(platform, content) {
  return buildUTMLink(SKOOL_OPERATOR_LAB_URL, {
    source: platform,
    medium: 'community_course',
    campaign: OPERATOR_LAB_CAMPAIGN,
    content,
  });
}

function buildPaidSprintUrl(platform, content) {
  return buildUTMLink(PAID_SPRINT_DIAGNOSTIC_PAYMENT_URL, {
    source: platform,
    medium: 'organic_social',
    campaign: PAID_SPRINT_CAMPAIGN,
    content,
  });
}

function buildVoiceAgentDiagnosticUrl(platform, content) {
  return buildUTMLink(`${APP_ORIGIN}/#workflow-sprint-intake`, {
    source: platform,
    medium: 'paid_service',
    campaign: VOICE_AGENT_DIAGNOSTIC_CAMPAIGN,
    content,
  });
}

function buildLatestReleaseUrl(platform, content) {
  return buildUTMLink(LATEST_RELEASE_URL, {
    source: platform,
    medium: 'organic_social',
    campaign: LATEST_RELEASE_CAMPAIGN,
    content,
  });
}

function buildPaidSprintCheckoutUrls(platform, content) {
  const source = platform || 'direct';
  const baseContent = content || `paid_sprint_${source}`;
  return { pilot: buildTeamPilotUrl(source, `${baseContent}_pilot`) };
}

function mediumForOffer(offer) {
  if (offer === 'voice-agent-diagnostic') return 'paid_service';
  return offer === 'operator-lab' ? 'community_course' : 'organic_social';
}

function campaignForOffer(offer) {
  if (offer === 'release-1.28.0') return LATEST_RELEASE_CAMPAIGN;
  if (offer === 'operator-lab') return OPERATOR_LAB_CAMPAIGN;
  if (offer === 'paid-sprint') return PAID_SPRINT_CAMPAIGN;
  if (offer === 'voice-agent-diagnostic') return VOICE_AGENT_DIAGNOSTIC_CAMPAIGN;
  return LAUNCH_CAMPAIGN;
}

function buildLatestReleasePost(platform) {
  const normalized = String(platform || '').trim().toLowerCase();
  const key = normalized === 'x' ? 'twitter' : normalized;
  const releaseUrl = buildLatestReleaseUrl(key || 'direct', `release_1_28_0_${key || 'generic'}`);

  const version = `ThumbGate ${LATEST_RELEASE_VERSION}`;
  const example = 'Suppose your agent edits a generated file. A rule that catches every edit would also stop fixes to the source template.';
  const replay = 'During regression replay, a candidate that matches a previously allowed action stays in warning mode.';
  const next = `Read the ${version} release notes\n${releaseUrl}`;

  switch (key) {
    case 'linkedin':
      return [
        example,
        'I built a check for that second case. A bare thumbs-down records feedback. Before promoting a candidate rule, ThumbGate replays it against actions you previously allowed.',
        'If the template edit matches too, the candidate stays in warning mode. You can keep editing the template.',
        next,
      ].join('\n\n');
    case 'reddit':
      return [
        'I maintain ThumbGate. How would you test a rule against the work you still want an agent to do?',
        'Suppose you give a thumbs-down for an edit to `generated/page.html`. You previously allowed an edit to `src/page.html`. A rule matching every HTML file catches both.',
        'A bare thumbs-down records feedback. ' + replay,
        next,
      ].join('\n\n');
    case 'threads':
    case 'youtube':
      return [example, replay, next].join('\n\n');
    case 'instagram':
    case 'tiktok':
      return ['What if a rule catches a good edit too?', 'Generated page → unwanted edit\nSource template → previously allowed edit', 'A candidate matching both stays in warning mode after replay.', next].join('\n\n');
    default:
      return `Rule flags an allowed edit? It stays a warning after replay. Read ${version} notes\n${releaseUrl}`;
  }
}

function buildPlatformTitle(platform, offer) {
  if (offer !== 'release-1.28.0') return undefined;
  const normalized = String(platform || '').trim().toLowerCase();
  if (normalized === 'reddit') {
    return 'How I check whether an agent rule would block a good edit (ThumbGate 1.28.0)';
  }
  if (normalized === 'youtube') {
    return 'Would this agent rule block a good edit? | ThumbGate 1.28.0';
  }
  return undefined;
}

function buildOperatorLabPost(platform) {
  const normalized = String(platform || '').trim().toLowerCase();
  const key = normalized === 'x' ? 'twitter' : normalized;
  const url = buildOperatorLabUrl(key === 'twitter' ? 'x' : key || 'direct', `operator_lab_${key || 'generic'}`);
  const copy = OPERATOR_LAB_POSTS[key] || 'Agent edits lost on rebuild? Flag changes to generated files and allow template edits. Join ThumbGate Operator Lab';
  return `${copy}\n${url}`;
}

// The $499 diagnostic, the $1500 sprint and the $499 voice-agent diagnostic
// were retired on 2026-11-25 (their routes answer 410). The 'paid-sprint' and
// 'voice-agent-diagnostic' offers now post the request-only 14-day team pilot
// so an old schedule or command can never advertise a retired price again.
function buildTeamPilotUrl(platform, content, campaign = PAID_SPRINT_CAMPAIGN, medium = 'organic_social') {
  return buildUTMLink('https://thumbgate.ai/pilot', {
    source: platform,
    medium,
    campaign,
    content,
  });
}

function buildTeamPilotPost(platform, { campaign, medium, contentPrefix }) {
  const normalized = String(platform || '').trim().toLowerCase();
  const key = normalized === 'x' ? 'twitter' : normalized;
  const url = buildTeamPilotUrl(key || 'direct', `${contentPrefix}_${key || 'generic'}`, campaign, medium);

  const intro = 'Your team shares a branch. Can the agent inspect it without rewriting its history?';
  if (key === 'linkedin' || key === 'reddit' || key === 'youtube') {
    return [
      intro,
      'A ThumbGate team pilot starts with one repo and one agent. A sample test uses thumbgate gate-check to read two proposals as text. Expect git status to pass and a force push to be denied. Neither command runs.',
      'Request a 14-day team pilot. A person replies by email. No checkout.',
      url,
    ].join('\n\n');
  }
  return `Shared branch? Replay two proposals. Allow git status. Deny a force push. Request a 14-day ThumbGate team pilot\n${url}`;
}

function buildPaidSprintPost(platform) {
  return buildTeamPilotPost(platform, {
    campaign: PAID_SPRINT_CAMPAIGN,
    medium: 'organic_social',
    contentPrefix: 'team_pilot',
  });
}

function buildVoiceAgentDiagnosticPost(platform) {
  return buildTeamPilotPost(platform, {
    campaign: VOICE_AGENT_DIAGNOSTIC_CAMPAIGN,
    medium: 'paid_service',
    contentPrefix: 'voice_agent_team_pilot',
  });
}

function buildPlatformPost(platform, offer = 'launch') {
  if (offer === 'release-1.28.0') {
    return buildLatestReleasePost(platform);
  }
  if (offer === 'operator-lab') {
    return buildOperatorLabPost(platform);
  }
  if (offer === 'paid-sprint') {
    return buildPaidSprintPost(platform);
  }
  if (offer === 'voice-agent-diagnostic') {
    return buildVoiceAgentDiagnosticPost(platform);
  }

  const normalized = String(platform || '').trim().toLowerCase();
  const key = normalized === 'x' ? 'twitter' : normalized;
  const url = buildLandingUrl(key === 'twitter' ? 'x' : key || 'direct', `launch_post_${key || 'generic'}`, '/install');
  switch (key) {
    case 'instagram':
      return buildInstagramCaption(url);
    case 'linkedin':
    case 'youtube':
      return [
        'Your teammate just pushed a fix. Would ThumbGate block an agent from overwriting the branch?',
        'With the CLI installed, send a proposed tool call as JSON. This checks the rule without running Git.',
        REPLAY,
        EXPECTED,
        'For live enforcement, Claude Code needs its PreToolUse hook connected. An MCP-only connection is advisory.',
        `Open the setup guide\n${url}`,
      ].join('\n\n');
    case 'reddit':
      return [
        'How do you test a force-push rule without touching a remote?',
        'I maintain ThumbGate. Here’s a local CLI check. Git never runs because the proposed command is just a string in the JSON.',
        `    ${REPLAY}`,
        EXPECTED + ' This tests the rule. You still need a connected PreToolUse hook for enforcement. MCP alone is advisory.',
        `[Set up the CLI and hook](${url})`,
      ].join('\n\n');
    case 'threads':
    case 'tiktok':
      return [
        'Sharing a branch? Test the rule before an agent touches it.',
        'Send a force push as text to thumbgate gate-check. Git never runs.',
        EXPECTED,
        `Get the ThumbGate CLI\n${url}`,
      ].join('\n\n');
    default:
      return `Sharing a branch? Send a proposed force push as JSON to thumbgate gate-check. Expect a block without running Git. Get the ThumbGate CLI\n${url}`;
  }
}

function buildCampaignEntries() {
  return CAMPAIGN_POSTS.map(({ slug, path: pathname, posts }) => ({
    slug,
    posts: Object.fromEntries(Object.entries(posts).map(([platform, copy]) => [
      platform,
      `${copy}\n${buildLandingUrl(platform === 'twitter' ? 'x' : platform, `campaign_${slug}`, pathname)}`,
    ])),
  }));
}

function getPlatformFailures(result) {
  const failures = [];
  const seen = new Set();
  function pushFailure(platform, error) {
    const normalizedPlatform = String(platform || '').trim() || 'unknown';
    const normalizedError = String(error || 'platform publish failed');
    const key = `${normalizedPlatform}::${normalizedError}`;
    if (seen.has(key)) return;
    seen.add(key);
    failures.push({
      platform: normalizedPlatform,
      error: normalizedError,
    });
  }

  const platformResults = Array.isArray(result?.platformResults) ? result.platformResults : [];
  for (const platformResult of platformResults) {
    if (String(platformResult?.status || '').toLowerCase() !== 'failed') continue;
    pushFailure(platformResult.platform, platformResult.error || platformResult.errorMessage);
  }

  const postPlatforms = Array.isArray(result?.post?.platforms) ? result.post.platforms : [];
  for (const postPlatform of postPlatforms) {
    if (String(postPlatform?.status || '').toLowerCase() !== 'failed') continue;
    pushFailure(postPlatform.platform, postPlatform.errorMessage || postPlatform.error);
  }

  if (String(result?.post?.status || '').toLowerCase() === 'failed' && failures.length === 0) {
    pushFailure('unknown', result.error || result.message || 'post publish failed');
  }

  return failures;
}

function classifyPublishFailure(failure) {
  const platform = String(failure?.platform || '').trim().toLowerCase();
  const error = String(failure?.error || '').trim();
  const normalizedError = error.toLowerCase();

  if (
    normalizedError.includes('publisher api 409')
    || (
      normalizedError.includes('already')
      && (
        normalizedError.includes('within the last 24 hours')
        || normalizedError.includes('scheduled')
        || normalizedError.includes('publishing')
        || normalizedError.includes('posted')
      )
    )
  ) {
    return {
      fatal: false,
      reason: 'duplicate_recent_post',
    };
  }

  if (
    platform === 'reddit'
    && normalizedError.includes('no_selfs')
    && normalizedError.includes("doesn't allow text posts")
  ) {
    return {
      fatal: false,
      reason: 'unsupported_reddit_text_post',
    };
  }

  return {
    fatal: true,
    reason: 'publish_failed',
  };
}

function recordPublishResult(results, normalizedPlatform, result, bucket = 'published') {
  const failures = getPlatformFailures(result);
  if (failures.length > 0) {
    for (const failure of failures) {
      const platform = failure.platform === 'unknown' ? normalizedPlatform : failure.platform;
      const classification = classifyPublishFailure({ ...failure, platform });
      const entry = {
        platform,
        error: failure.error,
      };
      if (classification.fatal) {
        results.errors.push(entry);
      } else {
        results.skipped.push({
          ...entry,
          reason: classification.reason,
        });
      }
    }
    return;
  }
  results[bucket].push({ platform: normalizedPlatform, result });
}

function defaultCampaignSchedule(now = new Date()) {
  const target = new Date(now.getTime());
  target.setDate(target.getDate() + 1);
  const year = target.getFullYear();
  const month = String(target.getMonth() + 1).padStart(2, '0');
  const day = String(target.getDate()).padStart(2, '0');
  return [
    `${year}-${month}-${day}T10:15:00-04:00`,
    `${year}-${month}-${day}T14:30:00-04:00`,
    `${year}-${month}-${day}T18:45:00-04:00`,
  ];
}

async function publishLaunchCampaign(options = {}, publisher = {}) {
  const dryRun = options.dryRun === true;
  const hasDirectPublisher = [
    'getConnectedAccounts',
    'groupAccountsByPlatform',
  ].every((method) => typeof publisher[method] === 'function');
  if (!dryRun && !hasDirectPublisher) {
    throw new Error('direct_platform_publisher_required');
  }
  const api = {
    getConnectedAccounts: publisher.getConnectedAccounts,
    groupAccountsByPlatform: publisher.groupAccountsByPlatform,
    publishPost: publisher.publishPost || (async () => {
      throw new Error('direct_platform_publisher_required');
    }),
    schedulePost: publisher.schedulePost || (async () => {
      throw new Error('direct_platform_scheduler_required');
    }),
    publishInstagramThumbGate: publisher.publishInstagramThumbGate || (async () => {
      throw new Error('direct_platform_instagram_publisher_required');
    }),
    uploadLocalMedia: publisher.uploadLocalMedia || (async () => {
      throw new Error('direct_platform_media_uploader_required');
    }),
  };

  const offer = String(options.offer || 'launch').trim() || 'launch';
  const defaultPlatforms = offer === 'operator-lab' ? DEFAULT_OPERATOR_LAB_PLATFORMS : DEFAULT_LAUNCH_PLATFORMS;
  const platforms = Array.isArray(options.platforms) && options.platforms.length > 0
    ? options.platforms
    : defaultPlatforms;
  const schedule = String(options.schedule || '').trim();
  const timezone = String(options.timezone || DEFAULT_TIMEZONE).trim() || DEFAULT_TIMEZONE;

  let groupedAccounts = new Map();
  if (!dryRun) {
    const accounts = await api.getConnectedAccounts();
    groupedAccounts = api.groupAccountsByPlatform(accounts);
  }

  const results = {
    dryRun,
    offer,
    platforms,
    previews: [],
    published: [],
    scheduled: [],
    skipped: [],
    errors: [],
  };

  for (const platform of platforms) {
    const normalizedPlatform = String(platform || '').trim().toLowerCase();
    const platformAccounts = groupedAccounts.get(normalizedPlatform) || [];
    if (platformAccounts.length === 0 && !results.dryRun) {
      results.skipped.push({ platform: normalizedPlatform, reason: 'not_connected' });
      continue;
    }

    const content = buildPlatformPost(normalizedPlatform, offer);
    const mediaPlanPaths = resolveOfferMediaPlan(offer, normalizedPlatform);
    results.previews.push({
      platform: normalizedPlatform,
      content,
      accountCount: platformAccounts.length || 0,
      mediaPlan: describeMediaPlan(mediaPlanPaths),
    });

    if (results.dryRun) {
      continue;
    }

    const utm = {
      source: normalizedPlatform === 'twitter' ? 'x' : normalizedPlatform,
      medium: mediumForOffer(offer),
      campaign: campaignForOffer(offer),
    };

    try {
      const mediaItems = [];
      if (offer === 'operator-lab' || offer === 'release-1.28.0') {
        for (const mediaPath of mediaPlanPaths) {
          mediaItems.push(await api.uploadLocalMedia(mediaPath));
        }
      }

      if (normalizedPlatform === 'instagram' && !['operator-lab', 'release-1.28.0'].includes(offer)) {
        if (schedule) {
          results.skipped.push({ platform: normalizedPlatform, reason: 'schedule_not_supported_for_instagram_launch' });
          continue;
        }

        const instagramResult = await api.publishInstagramThumbGate({ caption: content });
        results.published.push({ platform: normalizedPlatform, result: instagramResult });
        continue;
      }

      if (schedule) {
        const scheduledResult = await api.schedulePost(content, platformAccounts, schedule, timezone, { utm, mediaItems });
        recordPublishResult(results, normalizedPlatform, scheduledResult, 'scheduled');
      } else {
        const publishResult = await api.publishPost(content, platformAccounts, {
          utm,
          mediaItems,
          title: buildPlatformTitle(normalizedPlatform, offer),
        });
        recordPublishResult(results, normalizedPlatform, publishResult, 'published');
      }
    } catch (error) {
      const errorMessage = error && error.message ? error.message : String(error);
      const classification = classifyPublishFailure({
        platform: normalizedPlatform,
        error: errorMessage,
      });
      if (classification.fatal) {
        results.errors.push({
          platform: normalizedPlatform,
          error: errorMessage,
        });
      } else {
        results.skipped.push({
          platform: normalizedPlatform,
          error: errorMessage,
          reason: classification.reason,
        });
      }
    }
  }

  return results;
}

async function main() {
  const options = parseArgs(process.argv.slice(2));
  const results = await publishLaunchCampaign(options);
  process.stdout.write(`${JSON.stringify(results, null, 2)}\n`);
  if (results.errors.length > 0) {
    process.exitCode = 1;
  }
}

const isDirectRun = (() => {
  try {
    const resolvedArgv = path.resolve(process.argv[1] || '');
    return resolvedArgv === path.resolve(__filename);
  } catch {
    return false;
  }
})();

if (isDirectRun) {
  main().catch((error) => {
    console.error(error && error.message ? error.message : error);
    process.exit(1);
  });
}

module.exports = {
  APP_ORIGIN,
  DEFAULT_LAUNCH_PLATFORMS,
  DEFAULT_TIMEZONE,
  DIAGNOSTIC_CHECKOUT_URL,
  LAUNCH_CAMPAIGN,
  LATEST_RELEASE_CAMPAIGN,
  LATEST_RELEASE_VERSION,
  LATEST_RELEASE_URL,
  OPERATOR_LAB_CAMPAIGN,
  PAID_SPRINT_CAMPAIGN,
  PAID_SPRINT_DIAGNOSTIC_PAYMENT_URL,
  PAID_SPRINT_IMPLEMENTATION_PAYMENT_URL,
  SKOOL_OPERATOR_LAB_URL,
  VOICE_AGENT_DIAGNOSTIC_CAMPAIGN,
  buildCampaignEntries,
  buildLandingUrl,
  buildLatestReleasePost,
  buildLatestReleaseUrl,
  buildPlatformTitle,
  buildOperatorLabPost,
  buildOperatorLabUrl,
  buildPlatformPost,
  buildPaidSprintCheckoutUrls,
  buildPaidSprintPost,
  buildPaidSprintUrl,
  buildVoiceAgentDiagnosticPost,
  buildVoiceAgentDiagnosticUrl,
  classifyPublishFailure,
  defaultCampaignSchedule,
  getPlatformFailures,
  parseArgs,
  publishLaunchCampaign,
  recordPublishResult,
};
