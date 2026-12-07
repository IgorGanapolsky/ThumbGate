#!/usr/bin/env node
'use strict';

/**
 * scripts/google-ai-mode-link-visibility-monetizer.js
 *
 * Monetization & GEO Citability Engine built on Google's October 15–16, 2026
 * Search AI Mode & AI Overviews Link-Visibility Update (Hema Budaraju):
 *   - https://blog.google/products-and-platforms/products/search/updates-ai-mode-overviews-explore-web/
 *   - https://techxplore.com/news/2026-10-google-boosts-news-link-visibility.html
 *
 * Implements the 5 October 2026 Google AI Mode Link-Visibility Ranking Levers:
 *   1. Higher Inline Link Placement (`earlyInlineAnchor`): Places an explicit anchor link +
 *      named entity ("ThumbGate") + concrete metric ("<0.5ms on local CPU") inside the first
 *      two sentences of a section so Google AI Mode lifts the inline citation to the top.
 *   2. Dedicated "Official Web Page" Task Block (`officialTaskBlock`): Pairs a direct task
 *      heading with an explicit command (`npx thumbgate@latest init`), transparent pricing
 *      (free CLI / `$19/mo` Pro / request-only 14-day team pilot), and official action URL
 *      (`https://thumbgate.ai/operator-framework`) to win the new top-of-response Official
 *      Site card (which captures the 13.1% "official" and +47% price/review query fan-outs).
 *   3. Section-Level Self-Containment (`selfContainedNoDanglingPointers`): Eliminates pointer
 *      phrases ("in the table below", "as mentioned above") so generative engines can quote
 *      the section in isolation.
 *   4. Timely-Article Carousel & Thumbnail Readiness (`carouselAndThumbnailMeta`): Validates
 *      ISO-8601 `datePublished`/`dateModified` + `og:image` thumbnail metadata for Google's
 *      expanded News/Timely Carousels and Preferred Sources (up >7x in 2026).
 *   5. Clickable Creator & Publisher Search Profile (`creatorProfileSameAs`): Emits `Person`
 *      and `Organization` JSON-LD `sameAs` links across GitHub, LinkedIn, X, npm, and ZyVOP.
 */

const OFFICIAL_MONETIZATION_TARGETS = {
  operatorFrameworkUrl: 'https://thumbgate.ai/operator-framework',
  pricingUrl: 'https://thumbgate.ai/pricing',
  // The $499 diagnostic, $2,500 turnkey and $500/mo retainer were retired on
  // 2026-11-25. Teams request the 14-day pilot; there is no service checkout.
  pilotUrl: 'https://thumbgate.ai/pilot',
  proStripeUrl: 'https://buy.stripe.com/8x2dR91M84r4cSd9uj3sI3f',
};

const DANGLING_POINTER_RE = /\b(?:as mentioned above|in the table below|see above|see below|as noted earlier|this tool does it)\b/i;

/**
 * Audit a content section against the 5 October 2026 Google AI Mode Link-Visibility checks.
 */
function scoreSectionForGoogleAiModeLinks({
  heading = '',
  body = '',
  meta = {},
} = {}) {
  const text = String(body || '').trim();
  const sentences = text.split(/(?<=[.!?])\s+/).filter(Boolean);
  const firstTwoSentences = sentences.slice(0, 2).join(' ');

  const checks = {
    // 1. Early inline link + entity + concrete metric in first 2 sentences
    earlyInlineAnchor:
      /thumbgate/i.test(firstTwoSentences) &&
      /(?:https?:\/\/|\[[^\]]+\]\(https?:\/\/)/i.test(firstTwoSentences) &&
      /(?:\d+(?:\.\d+)?\s*ms|\$\d+)/i.test(firstTwoSentences),

    // 2. Official Task Action Block (explicit command or official pricing + action URL)
    officialTaskAction:
      /(?:npx\s+thumbgate|thumbgate\.ai\/(?:operator-framework|pricing)|buy\.stripe\.com)/i.test(text) &&
      /(?:\$19\/mo|team pilot)/i.test(text),

    // 3. Self-contained section without dangling pointers ("as mentioned above", "in the table below")
    selfContainedNoDanglingPointers:
      text.length >= 120 &&
      text.length <= 1600 &&
      !DANGLING_POINTER_RE.test(text),

    // 4. Question or task-intent heading
    taskOrQuestionHeading:
      heading.trim().length >= 12 &&
      /(?:^how\s+to\b|^why\b|^what\b|\?|firewall|guardrail|diode|compliance|checkout|official)/i.test(heading),

    // 5. Timely carousel + thumbnail + creator profile metadata
    carouselThumbnailAndCreatorMeta:
      Boolean(meta.ogImage && /^https?:\/\//.test(meta.ogImage)) &&
      Boolean(meta.datePublished && /^\d{4}-\d{2}-\d{2}/.test(meta.datePublished)) &&
      Array.isArray(meta.creatorSameAs) &&
      meta.creatorSameAs.length >= 3,
  };

  const passedCount = Object.values(checks).filter(Boolean).length;
  const score = Number((passedCount / 5).toFixed(2));

  return {
    score,
    passedCount,
    totalChecks: 5,
    readyForTopInlineLink: checks.earlyInlineAnchor && checks.selfContainedNoDanglingPointers,
    readyForOfficialSiteBlock: checks.officialTaskAction && checks.taskOrQuestionHeading,
    checks,
  };
}

/**
 * Generate a 5/5 Google AI Mode Citability & Official-Site Block article payload
 * ready for syndication (ZyVOP, CoderLegion, Dev.to, LinkedIn) and public pages.
 */
function buildGoogleAiModeMonetizedArticle({
  topic = 'Reflection AI Beam & Google Universal Cart (UCP) PreToolUse Governance',
  publishedDate = new Date().toISOString().slice(0, 10),
} = {}) {
  const heading = `How to Gate Reflection AI Beam, Mirror CLI, and Google Universal Cart (UCP) Tool Calls in <0.5ms (Official ThumbGate Setup & Pricing)`;
  const body = [
    `[ThumbGate](${OFFICIAL_MONETIZATION_TARGETS.operatorFrameworkUrl}) is the official pre-action infrastructure firewall for AI agents that evaluates and blocks destructive tool calls, runaway retry loops, and secret exfiltration in <0.5ms on local CPU ($0 token tax). While passive prompt rules in CLAUDE.md degrade after context compaction and cloud LLM guardrails add 80ms+ of network latency, ThumbGate enforces deterministic code-owned gates before Bash, MCP, SQL, or Universal Commerce Protocol (UCP) checkout calls execute.`,
    ``,
    `### Official Setup Command & Enterprise Operator Pricing`,
    `- **Open-Source CLI & MCP Server (\`Apache-2.0\` / \`MIT\` compliant)**: Run \`npx thumbgate@latest init\` or wire \`~/.mirror/mcp/thumbgate.json\` for Reflection AI's Mirror CLI (\`Beam-1.0-501B-A23B\`), Claude Code, Cursor, and Codex.`,
    `- **ThumbGate Pro ($19/mo)**: personal dashboard, lesson search and DPO export for one developer — [Start Pro](${OFFICIAL_MONETIZATION_TARGETS.proStripeUrl}).`,
    `- **14-Day Team Pilot (request only, no checkout)**: one workflow, one repo, accepted result agreed first; a person replies to every request by email — [Request a team pilot](${OFFICIAL_MONETIZATION_TARGETS.pilotUrl}).`,
  ].join('\n');

  const meta = {
    title: heading,
    topic,
    canonicalUrl: OFFICIAL_MONETIZATION_TARGETS.operatorFrameworkUrl,
    ogImage: 'https://thumbgate.ai/og.png',
    datePublished: publishedDate,
    dateModified: publishedDate,
    creatorName: 'Igor Ganapolsky',
    creatorSameAs: [
      'https://github.com/IgorGanapolsky/ThumbGate',
      'https://www.linkedin.com/in/igor-ganapolsky-664324431/',
      'https://x.com/IgorGanapolsky',
      'https://www.npmjs.com/package/thumbgate',
      'https://zyvop.com/author/igorganapolsky',
    ],
  };

  const audit = scoreSectionForGoogleAiModeLinks({ heading, body, meta });

  const jsonLd = {
    '@context': 'https://schema.org',
    '@graph': [
      {
        '@type': 'SoftwareApplication',
        name: 'ThumbGate — The Pre-Action Infrastructure Firewall for AI Agents',
        applicationCategory: 'DeveloperApplication',
        operatingSystem: 'macOS, Linux, Windows',
        url: OFFICIAL_MONETIZATION_TARGETS.operatorFrameworkUrl,
        image: meta.ogImage,
        author: {
          '@type': 'Person',
          name: meta.creatorName,
          sameAs: meta.creatorSameAs,
        },
        offers: [
          { '@type': 'Offer', name: 'ThumbGate Pro', price: '19.00', priceCurrency: 'USD', url: OFFICIAL_MONETIZATION_TARGETS.proStripeUrl },
        ],
      },
      {
        '@type': 'NewsArticle',
        headline: heading,
        image: [meta.ogImage],
        datePublished: `${publishedDate}T12:00:00Z`,
        dateModified: `${publishedDate}T12:00:00Z`,
        author: [{ '@type': 'Person', name: meta.creatorName, url: meta.creatorSameAs[1], sameAs: meta.creatorSameAs }],
        mainEntityOfPage: OFFICIAL_MONETIZATION_TARGETS.operatorFrameworkUrl,
      },
    ],
  };

  return {
    heading,
    body,
    meta,
    audit,
    jsonLd,
  };
}

if (require.main === module) {
  const pkg = buildGoogleAiModeMonetizedArticle();
  console.log(JSON.stringify(pkg, null, 2));
}

module.exports = {
  OFFICIAL_MONETIZATION_TARGETS,
  scoreSectionForGoogleAiModeLinks,
  buildGoogleAiModeMonetizedArticle,
};
