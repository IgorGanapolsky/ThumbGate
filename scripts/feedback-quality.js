'use strict';

const GENERIC_PHRASE_RULES = {
  positive: [
    /^up$/,
    /^thumbs?\s*up$/,
    /^thumbs\s+up$/,
    /^that worked$/,
    /^it worked$/,
    /^worked$/,
    /^looks good$/,
    /^looked good$/,
    /^good job$/,
    /^good work$/,
    /^nice work$/,
    /^perfect$/,
    /^approved$/,
    /^lgtm$/,
  ],
  negative: [
    /^down$/,
    /^thumbs?\s*down$/,
    /^thumbs\s+down$/,
    /^that failed$/,
    /^it failed$/,
    /^failed$/,
    /^that was wrong$/,
    /^wrong$/,
    /^bad$/,
    /^fix this$/,
    /^broken$/,
  ],
};

const CLARIFICATION_CONFIG = {
  positive: {
    prompt: 'What specifically worked that should be repeated?',
    example: 'Example: "The agent showed test output before claiming done."',
    missingFields: ['whatWorked'],
  },
  negative: {
    prompt: 'What failed and what should change next time?',
    example: 'Example: "It skipped tests and should run npm test before closing the task."',
    missingFields: ['whatWentWrong', 'whatToChange'],
  },
};

function normalizeFeedbackSignal(signal) {
  const normalized = normalizeFeedbackText(signal);
  if (['negative', 'down', 'thumbs down', 'thumbsdown', 'bad'].includes(normalized)) {
    return 'negative';
  }
  return 'positive';
}

function normalizeFeedbackText(value) {
  return String(value || '')
    .toLowerCase()
    .replace(/[_-]+/g, ' ')
    .replace(/[^\w\s]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

// Damerau-Levenshtein (optimal string alignment): a swapped pair such as "dwon" costs 1, not 2.
function editDistance(a, b) {
  const left = String(a || '');
  const right = String(b || '');
  const dp = Array.from({ length: left.length + 1 }, () => Array(right.length + 1).fill(0));
  for (let i = 0; i <= left.length; i++) dp[i][0] = i;
  for (let j = 0; j <= right.length; j++) dp[0][j] = j;
  for (let i = 1; i <= left.length; i++) {
    for (let j = 1; j <= right.length; j++) {
      const cost = left[i - 1] === right[j - 1] ? 0 : 1;
      dp[i][j] = Math.min(
        dp[i - 1][j] + 1,
        dp[i][j - 1] + 1,
        dp[i - 1][j - 1] + cost,
      );
      if (i > 1 && j > 1 && left[i - 1] === right[j - 2] && left[i - 2] === right[j - 1]) {
        dp[i][j] = Math.min(dp[i][j], dp[i - 2][j - 2] + 1);
      }
    }
  }
  return dp[left.length][right.length];
}

function isNearThumbToken(token) {
  const value = String(token || '');
  if (value.length < 4) return false;
  return editDistance(value, 'thumb') <= 1 || editDistance(value, 'thumbs') <= 2;
}

// "up" is two letters, so edit distance alone is too loose ("us", "in", "on" are all 1 away).
// Accept the word itself, a doubled letter, and the keys that sit next to it (uo, ui, ip, yp, pu).
const UP_VARIANTS = new Set(['up', 'upp', 'uup', 'uo', 'ui', 'ul', 'ip', 'yp', 'op', 'pu', 'ups']);

function isNearUpToken(token) {
  return UP_VARIANTS.has(String(token || ''));
}

// Real words one edit away from "down" that are not typos of it.
const NOT_DOWN = new Set(['dawn', 'gown', 'town', 'sown', 'mown', 'lown', 'own', 'dow']);

function isNearDownToken(token) {
  const value = String(token || '');
  if (value.length < 3 || NOT_DOWN.has(value)) return false;
  return editDistance(value, 'down') <= 1;
}

function directionOf(token) {
  if (isNearDownToken(token)) return 'down';
  if (isNearUpToken(token)) return 'up';
  return null;
}

// "thumbsup", "thumbs-down" (hyphen is normalised to a space), "thumbdwon", "thmbsup".
function splitGluedThumbToken(token) {
  const value = String(token || '');
  if (value.length < 6) return null;
  for (let cut = 4; cut <= 7 && cut < value.length; cut++) {
    const direction = directionOf(value.slice(cut));
    if (direction && isNearThumbToken(value.slice(0, cut))) return direction;
  }
  return null;
}

// "👎👎", "double thumbs down", "huge thumbs up": the same thumb, meant more strongly.
const LOUD_WORDS = /^\s*(?:a\s+)?(?:double|triple|two|three|2x?|3x?|big|huge|massive)\s+(?=th?u)/i;
// Other emojis count only when they are the whole message: "🔥 the old branch" is an instruction, not praise.
const ONLY_EMOJI = { up: /^(?:(?:❤️?|🔥|💯|🎉|👏|🙌)[\u{1F3FB}-\u{1F3FF}]?\s*)+$/u, down: /^(?:(?:😡|😠|🤬|💩)\s*)+$/u };
// "thumbs up button is broken" and "👍 icon is misaligned" talk about a thumb. They do not give one.
const ABOUT_A_THUMB = /^(?:thumbs?[\s-]*(?:up|down)|[👍👎][\u{1F3FB}-\u{1F3FF}]?)\s+(?:buttons?|icons?|emojis?|counts?|counters?|images?|labels?|columns?|tests?|handlers?|hooks?|votes?|reactions?|gestures?|animations?|page|the\s+(?:page|list|screen))\b/iu;

function detectFeedbackSignal(value) {
  const text = String(value || '');
  if (ABOUT_A_THUMB.test(text.trim())) return null;
  for (const signal of ['up', 'down']) {
    if (ONLY_EMOJI[signal].test(text.trim())) return { signal, confidence: 'emoji', match: text.trim(), strength: 1 };
  }
  const loud = LOUD_WORDS.test(text);
  const detected = detectOneThumb(loud ? text.replace(LOUD_WORDS, '') : text);
  if (!detected) return null;
  const thumb = detected.signal === 'up' ? '👍' : '👎';
  const lead = /^(?:[👍👎][\u{1F3FB}-\u{1F3FF}]?\s*)+/u.exec(text.trim());
  const repeated = lead ? lead[0].split(thumb).length - 1 : 0;
  return { ...detected, strength: loud || repeated > 1 ? 2 : 1 };
}

function detectOneThumb(value) {
  const raw = String(value || '');
  const leading = raw.trimStart();
  if (/^["'`]/.test(leading)) return null;
  if (/^👎(?:🏻|🏼|🏽|🏾|🏿)?/u.test(leading)) return { signal: 'down', confidence: 'emoji', match: '👎' };
  if (/^👍(?:🏻|🏼|🏽|🏾|🏿)?/u.test(leading)) return { signal: 'up', confidence: 'emoji', match: '👍' };

  const normalized = normalizeFeedbackText(raw);
  if (!normalized) return null;

  const exactDown = [
    /^thumbs?\s*down\b/,
    /^thumbs?down\b/,
    /^that failed\b/,
    /^it failed\b/,
    /^that was wrong\b/,
    /^that was bad\b/,
    /^this is wrong\b/,
    /^th(?:is|at) (?:response|answer) (?:is|was) (?:inadequate|wrong|bad|incorrect)\b/,
    /^that did(?: not|n t) work\b/,
    /^that does(?: not|n t) work\b/,
  ];
  if (exactDown.some((pattern) => pattern.test(normalized))) {
    return { signal: 'down', confidence: 'exact', match: normalized };
  }

  const exactUp = [
    /^thumbs?\s*up\b/,
    /^thumbs?up\b/,
    /^that worked\b/,
    /^it worked\b/,
    /^looks good\b/,
    /^good job\b/,
    /^good work\b/,
    /^nice work\b/,
    /^perfect\b(?! (?:number|square|hash|match|forward|pixel|information|competition)\w*\b)/,
    /^lgtm\b/,
    /^great job\b/,
    /^great work\b/,
    /^well done\b/,
    /^nicely done\b/,
  ];
  if (exactUp.some((pattern) => pattern.test(normalized))) {
    return { signal: 'up', confidence: 'exact', match: normalized };
  }

  const words = normalized.split(/\s+/).filter(Boolean);

  // Bare shorthand: "tu"/"td" only as the whole message, "+1"/"-1" only when followed by end or punctuation.
  if (words.length === 1 && words[0] === 'tu') return { signal: 'up', confidence: 'shorthand', match: 'tu' };
  if (words.length === 1 && words[0] === 'td') return { signal: 'down', confidence: 'shorthand', match: 'td' };
  // Punctuation must follow the digit directly: "-1.5", "+1.0" and "-1 != 0" are numbers, not thumbs.
  const plusMinus = /^([+-])1(?:$|[:,!;]|\.(?:\s|$))/.exec(leading.trimEnd());
  if (plusMinus) {
    return { signal: plusMinus[1] === '+' ? 'up' : 'down', confidence: 'shorthand', match: `${plusMinus[1]}1` };
  }

  const glued = splitGluedThumbToken(words[0]);
  if (glued) return { signal: glued, confidence: 'fuzzy', match: words[0] };
  if (!isNearThumbToken(words[0])) return null;
  const direction = directionOf(words[1]);
  if (direction) return { signal: direction, confidence: 'fuzzy', match: `${words[0]} ${words[1]}` };

  return null;
}

function isGenericFeedbackText(value, signal) {
  // "double thumbs down" says no more than "thumbs down", so it is not a lesson either.
  if (LOUD_WORDS.test(String(value || ''))) return isGenericFeedbackText(String(value).replace(LOUD_WORDS, ''), signal);
  const normalized = normalizeFeedbackText(value);
  if (!normalized) return false;
  const rules = GENERIC_PHRASE_RULES[signal] || [];
  if (rules.some((pattern) => pattern.test(normalized))) return true;
  // A typo or shorthand that is the whole message ("thumbs dwon", "td", "+1") carries no lesson either.
  const detected = detectFeedbackSignal(value);
  return Boolean(
    detected
    && (detected.confidence === 'fuzzy' || detected.confidence === 'shorthand')
    && normalizeFeedbackSignal(detected.signal) === signal
    && normalizeFeedbackText(detected.match) === normalized,
  );
}

/**
 * Score a captured feedback entry with the reward rubric in judge-reward-function.
 *
 * `assessFeedbackActionability` answers a binary question — is this promotable at
 * all. This answers the graded one: how good is the correction the operator wrote.
 * A 👎 whose whatToChange is "be better" and a 👎 that says "run npm test before
 * claiming green, see commit abc123" are both promotable; only one of them makes a
 * useful prevention rule.
 *
 * Deterministic by construction. `buildCompositeReward` runs its Boolean rubric
 * first and only consults an LLM judge if one is injected; we deliberately inject
 * none, so this returns `scoringMode: 'deterministic_only'` and costs nothing. That
 * matters: ANTHROPIC_API_KEY is frequently absent, and a scorer that silently
 * degrades to nothing is worse than one that never claimed the LLM path.
 *
 * Reporting only — nothing here gates promotion. Wiring a fresh quality signal
 * straight into enforcement would change which lessons become blocking rules, and
 * that decision deserves its own change with its own evidence.
 *
 * @returns {{score: number, label: string, scoringMode: string, dimensions: object, passed: boolean}|null}
 *   null when there is no corrective text worth scoring.
 */
function scoreFeedbackReward(params = {}) {
  const signal = normalizeFeedbackSignal(params.signal);
  const prediction = normalizeFeedbackText(
    signal === 'positive'
      ? (params.whatWorked || params.context)
      : (params.whatToChange || params.whatWentWrong || params.context),
  );
  if (!prediction) return null;

  // Lazy-require: judge-reward-function is a leaf, but feedback-quality is required
  // by feedback-loop and three other modules — keep the import cost off that path
  // until someone actually asks for a score.
  let buildCompositeReward;
  try {
    ({ buildCompositeReward } = require('./judge-reward-function'));
  } catch {
    return null;
  }
  if (typeof buildCompositeReward !== 'function') return null;

  const reward = buildCompositeReward({
    prediction,
    kind: 'feedback',
    signal,
    whatWentWrong: params.whatWentWrong,
    whatToChange: params.whatToChange,
  });
  return {
    score: reward.score,
    label: reward.label,
    scoringMode: reward.scoringMode || 'deterministic_only',
    dimensions: reward.deterministic ? reward.deterministic.dimensions : {},
    passed: Boolean(reward.deterministic && reward.deterministic.passed),
  };
}

function assessFeedbackActionability(params = {}) {
  const signal = normalizeFeedbackSignal(params.signal);
  const primaryFields = signal === 'positive'
    ? [
      { name: 'whatWorked', value: params.whatWorked },
      { name: 'context', value: params.context },
    ]
    : [
      { name: 'whatWentWrong', value: params.whatWentWrong },
      { name: 'context', value: params.context },
    ];

  const populated = primaryFields.filter((field) => normalizeFeedbackText(field.value));
  const specific = populated.find((field) => !isGenericFeedbackText(field.value, signal));

  if (specific) {
    return {
      promotable: true,
      signal,
      sourceField: specific.name,
      prompt: null,
      example: null,
      missingFields: [],
      issue: null,
      isGenericContext: false,
    };
  }

  const config = CLARIFICATION_CONFIG[signal];
  const issue = populated.length > 0 ? 'generic' : 'missing';

  return {
    promotable: false,
    signal,
    sourceField: null,
    prompt: config.prompt,
    example: config.example,
    missingFields: config.missingFields,
    issue,
    isGenericContext: populated.some((field) => field.name === 'context'),
  };
}

function buildClarificationMessage(params = {}) {
  const assessment = assessFeedbackActionability(params);
  if (assessment.promotable) return null;

  const intro = assessment.signal === 'positive'
    ? 'Positive signal logged, but it is not specific enough to promote to reusable memory.'
    : 'Negative signal logged, but it is not specific enough to promote to reusable memory.';

  return {
    needsClarification: true,
    prompt: assessment.prompt,
    example: assessment.example,
    missingFields: assessment.missingFields,
    message: `${intro} ${assessment.prompt}`,
  };
}

module.exports = {
  GENERIC_PHRASE_RULES,
  LOUD_WORDS,
  ABOUT_A_THUMB,
  detectFeedbackSignal,
  normalizeFeedbackSignal,
  normalizeFeedbackText,
  isGenericFeedbackText,
  assessFeedbackActionability,
  buildClarificationMessage,
  scoreFeedbackReward,
};
