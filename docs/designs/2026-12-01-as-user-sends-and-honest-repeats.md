# Refuse unproven sends as a person, block on one thumbs-down, and count repeats honestly

Status: draft for review. Author: Claude (Elephant). Date: 1 Dec 2026. Base: origin/main 9fd2267.
Brief: [concepts_brief.md](reviews/2026-12-01-as-user-sends-and-honest-repeats/concepts_brief.md). Owner of the repository and of every policy decision cited here: Igor Ganapolsky.

## Overview

ThumbGate's proof scorecard (`scripts/proof-scorecard.js`, `thumbgate scorecard`) scored 35 of 100 on the owner's Mac on 1 Dec 2026. An outside review of the same numbers found that some of them flattered the product. This change does four things:

1. A chat message posted with a person's own Teams or Slack account is refused unless the claims in it were backed by an evidence file. The refusal is on the never-unblockable outbound floor, next to `outbound-email-send`.
2. One thumbs-down from the person on the command their rated turn ran makes a learned rule that refuses the next run of that command. It took two (#5513).
3. Default counts use only thumbs the person typed. Rows guessed from prompt history are reported apart as `guessedThumbs`.
4. The repeat-miss metric counts a later thumbs-down that shares three or more specific words with an injected lesson, and it counts the agent's own record of a mistake. It no longer needs a matching tag.

A fifth, small part keeps folders the owner names out of every all-projects read (`~/.thumbgate/excluded-stores.txt`), because the owner's employer work must never be read.

## The Problem

1. **A message sent in the owner's name is only warned.** `outbound-chat-send` in `config/gates/default.json` matches Teams Graph, Slack, Discord and Telegram sends, but its action is `warn`. Since #5424 (1 Dec 2026) only gates in `DEFAULT_HARD_BLOCK_GATE_IDS` refuse a call, so an agent can post "all 8 PRs are merged" to a colleague as the owner with nothing checked. The outside review called this out as item 1. Email already has a hard floor (`outbound-email-send`, `adminOverride` digest-bound approval).
2. **A thumbed-down command comes back.** Bar 1 of the scorecard (`computeRepeatRate`) read "8/18 came back (44.4%) ... ThumbGate stopped every try on 0 of 8". A learned gate warns, and a warned call that runs counts as a repeat. Since #5513 two thumbs-downs from the person on one command make a `hardDeny` gate. The first repeat still runs.
3. **The approval rate was not the person's.** `thumbgate stats` printed 27% approval and the scorecard printed 52.7% lifetime on the same machine. `analyzeFeedback(..., { humanOnly: true })` kept every row with `reviewOrigin: "human"`, including rows tagged `auto-capture-fallback` or `claude-history-sync`, which were guessed from prompt text. The status line already dropped them (`strictHuman`). The outside review counted 24 guesses out of 37.
4. **The self-review said 0 repeat misses.** `computeLessonEffect` in `scripts/lesson-effect.js` counted a repeat only when a later thumbs-down shared a specific tag with the injected lesson. Typed thumbs rarely carry specific tags, and the agent's own `store-mistake` rows were never read, so a mistake the agent repeated twice to the same person showed as 0 per 100.
5. **Employer work was read.** The all-projects registry (`scripts/feedback-store-registry.js`) lists every store a capture ever touched. On 1 Dec a measurement run read `~/workspace/projects/.thumbgate`, which holds the owner's employer work. The owner forbade that.

## Goals

- A Graph chat or channel message post, or a Slack `chat.*` call that carries a user token, is denied under default settings unless the condition `outbound_send_evidence` was satisfied in the last 5 minutes, for the same project, with `--evidence` naming a non-empty file that still exists.
- `thumbgate unblock outbound-message-as-user` is refused, like the other outbound floors.
- Bot webhooks (Slack incoming webhooks, Teams connectors, Discord webhooks) keep today's warn-only behaviour.
- After one thumbs-down from the person on a command, the next PreToolUse check of that command is denied in a clean install, including after the person says "go ahead" to release the one-thumb hold.
- `analyzeFeedback(..., { humanOnly: true })` counts only `isCountedHumanFeedback` rows unless the caller passes `strictHuman: false`, and returns `guessedThumbs`.
- A later thumbs-down that shares at least 3 specific words with an injected lesson counts as a repeat miss, and so does an agent `store-mistake` row that is not the same event as a counted thumb.
- A store under an excluded folder is never listed, read or registered.
- Success measure: bar 1 of `thumbgate scorecard` on the owner's machine falls from 44.4% towards the 5% target within 30 days of release, while bar 3 (blocks overridden) stays under 2%.

## Non-Goals

- Checking that the evidence file supports the message's text. The file is the claim gate's proof; matching it to the text is a later design.
- A check for every thumbs-down (scorecard bar 2) and hook latency (bar 7).
- Changing how agent-written lessons promote: they still need three occurrences (`BLOCK_THRESHOLD`).
- Deleting guessed thumbs. They stay in the log and in distillation.

## Proposed design

### 1. `outbound-message-as-user`: a hard floor that an evidence file opens

A new declarative gate in `config/gates/default.json`, placed before `outbound-chat-send` so it matches first:

- `pattern`: a POST marker (`-X POST`, `--data`, `-d`, `--json`, `.post(`, `"POST"`), followed by either a Graph `/(chats|channels)/.../(messages|replies)` URL, or `slack.com/api/chat.(postMessage|scheduleMessage|update|meMessage)` with a user token in the same command (`xoxp-`, `$SLACK_USER_TOKEN` / `${SLACK_USER_TOKEN}`, or `as_user=true`).
- `action: "block"`, `severity: "critical"`, `unless: "outbound_send_evidence"`, and a new field `unlessEvidenceFile: true`.
- The message tells the agent to write its proof to a file and satisfy `outbound_send_evidence` with that file, and says that `thumbgate unblock` cannot lift it.

In `scripts/gates-engine.js`:

- The id joins `DEFAULT_HARD_BLOCK_GATE_IDS` (so posture never turns it into a warning), `UNCONDITIONAL_HARD_FLOOR_GATE_IDS` and `CATASTROPHIC_DECLARATIVE_GATE_IDS` (so it is evaluated before other gates, and `isNeverUnblockable` refuses an owner override).
- A new `gateUnlessSatisfied(gate, options)` replaces the three `gate.unless && isConditionSatisfied(gate.unless, ...)` checks (`evaluateCatastrophicDeclarativeGate`, `evaluateGatesAsyncInner`, `evaluateGatesInner`). For a gate without `unlessEvidenceFile`, it returns exactly what `isConditionSatisfied` returned. With `unlessEvidenceFile: true`, it also reads the satisfied entry's `evidence` from the same project-scoped state that `isConditionSatisfied` read, resolves it against the call's `cwd`, and returns true only if it is a regular file with size greater than 0. Any error returns false, which denies the call.

The 5-minute `TTL_MS` of a satisfied condition is unchanged, so one evidence file covers the sends of one short batch.

### 2. One thumbs-down from a person blocks

`HUMAN_BLOCK_THRESHOLD` in `scripts/auto-promote-gates.js` goes from 2 to 1. Everything that reads it is unchanged: a new gate from a group with `humanCount >= 1` is built with `action: "block"` and `hardDeny: true`; an existing warn gate upgrades. Two guards still apply before a block goes live:

- Self-Harness stage 3 (`safeRegressionCheck`) drops the new rule to `warn` when it would have blocked more than `REGRESSION_FALSE_BLOCK_LIMIT` prior safe actions.
- `gateMatchesOwnContext` and the inert-prose check refuse a rule that cannot match the command that produced it.

`hardDeny` eligibility is tenant-scoped since #5513 (`HARD_DENY_GATE_KEYS`), and `thumbgate unblock <gate>` still turns the rule into a timed, audited warning (the override counts against bar 3). Because #5497 attaches a thumb only to a command its rated turn ran, the thumbs-down names the command the person saw.

### 3. Real thumbs only

`analyzeFeedback` with `humanOnly` filters with `isCountedHumanFeedback` (from `scripts/human-feedback.js`, which excludes `claude-history-sync`, `auto-capture-fallback`, `auto-capture`, `auto-hook` and `automated` tags) unless `strictHuman === false`. It returns `guessedThumbs = human rows - counted rows`, and `normalizeAnalysisShape` defaults it to 0. `selectDashboardFeedback` in `scripts/dashboard.js` applies the same filter.

### 4. Honest repeat misses

- `scripts/prompt-lessons.js` `logInjections` also writes up to 16 `terms` of the lesson text.
- `scripts/lesson-effect.js` keeps `terms` when reading injections and adds `textTerms` (words of 4 or more letters, minus a stop list). A later thumbs-down recurs when it shares a specific tag, or at least `MIN_SHARED_TERMS = 3` terms.
- `scripts/statusline-human-counts.js` passes each thumbs-down's text (context, what went wrong, what to change, rated request and reply). It also passes the agent's `store-mistake` rows from its own store, unless one falls within `CORROBORATION_MS` (90 s) of a counted thumbs-down, since that is the same event recorded twice. Those rows never enter the thumb counts.

### 5. Excluded stores

`scripts/feedback-store-registry.js` reads folder roots from `~/.thumbgate/excluded-stores.txt` (one per line, `#` comments, `~/` expanded) and from `THUMBGATE_EXCLUDED_STORES` (comma-separated). `listStores` drops any store inside one, and `registerStore` never adds one. The scorecard, golden examples, lesson checks and the all-projects status line all read stores through `listStores`.

## Alternatives considered

- **Make `outbound-chat-send` itself a hard floor.** Rejected. It also matches bot webhooks, which CI and alerting use, and a blanket refusal would put bar 3 (false blocks) at risk. The outside review asked for sends "as Igor".
- **Use the email gate's digest-bound admin approval for chat.** Rejected for now. It needs a separately authenticated person for every message. The review asked for the claim gate's evidence, which an agent can produce on its own.
- **Accept any non-empty `--evidence` text.** Rejected. Free text ("I checked") is what the outside review objected to. A file is something a later reviewer can open.
- **Consume the evidence after one send.** Rejected for this change. Gate evaluation can run twice for one call (the canonical-retry pass in `evaluateGates`), so consuming inside the predicate could deny the real call. The 5-minute window is an accepted trade-off.
- **Keep two thumbs and make the first only a hold.** That is today's behaviour, and bar 1 measured 44.4% under it.
- **Count repeats by embedding similarity.** Rejected. It needs a model at hook time. Three shared specific words is deterministic and cheap.

## Accepted trade-offs

- The evidence file is not checked against the message. An agent can satisfy the condition with an unrelated file. This still stops the failure the review saw (a send with nothing checked), and the file stays as an audit trail. A later design can bind file to text.
- A Slack user token held in an environment variable with another name (`$TOKEN`) is not recognised as a user token. That send falls through to the warn-only `outbound-chat-send`.
- One thumbs-down can block a command the person meant only as a style remark. The regression check, `thumbgate unblock` and bar 3 bound the cost. If bar 3 rises above 2%, the threshold goes back to 2 for that project.
- Three shared words can link two unrelated thumbs-downs, which overstates repeat misses. That errs towards the honest side of the metric.

## Files

Protected files (gate-logic area):

- `config/gates/default.json`: new `outbound-message-as-user` gate.
- `scripts/gates-engine.js`: three id lists, `gateUnlessSatisfied`, three call sites.

Other files:

- `scripts/auto-promote-gates.js`: `HUMAN_BLOCK_THRESHOLD = 1`.
- `scripts/feedback-loop.js`, `scripts/dashboard.js`: real thumbs only, `guessedThumbs`.
- `scripts/prompt-lessons.js`, `scripts/lesson-effect.js`, `scripts/statusline-human-counts.js`: repeat misses.
- `scripts/feedback-store-registry.js`: excluded stores.
- `public/demo.html`, `public/guide.html`, `public/learn/claude-ship-agent-pr-rules.html`, `docs/demo/thumbs-down-hold/README.md`: copy that said two thumbs-downs.
- Tests: `tests/outbound-as-user-evidence.test.js`, `tests/real-thumbs-only.test.js`, `tests/excluded-stores.test.js`, `tests/lesson-effect.test.js`, `tests/dashboard.test.js`, `tests/thumbs-down-loop-e2e.test.js`, `tests/cursor-gate-path.test.js`, `tests/demo-page.test.js`, and `package.json` (test lists).
- `.changeset/honest-numbers-and-as-user-sends.md`, `.changeset/one-thumb-blocks.md`.

## Detailed Implementation Plan

1. Add the gate object to `config/gates/default.json` immediately before `outbound-chat-send`. Check that the pattern compiles (`tests/gates-engine-pattern-compile.test.js`).
2. In `scripts/gates-engine.js`, add the id to the three sets, add `gateUnlessSatisfied` next to `isConditionSatisfied`, and switch the three call sites.
3. Test (`tests/outbound-as-user-evidence.test.js`). Run the real `gate-check` hook in a temporary git project with default environment and a private `THUMBGATE_STATE_DIR`:
   - Teams Graph and Slack-with-`xoxp-` posts are denied and name the gate.
   - A satisfy with free text, or with a missing file, still denies.
   - A satisfy with a non-empty file allows.
   - A Slack incoming webhook is not denied.
   - `gateBlocks` or `isDefaultHardBlock` reports the id as blocking.
4. Set `HUMAN_BLOCK_THRESHOLD = 1`. Rewrite `tests/thumbs-down-loop-e2e.test.js`: one thumbs-down then "go ahead" leaves one `hardDeny` block gate and denies three later runs; a second thumbs-down keeps one gate and still denies. Update `tests/cursor-gate-path.test.js` (c) and `tests/demo-page.test.js` the same way, and the four copy files.
5. Change `analyzeFeedback` and `selectDashboardFeedback`. Add `tests/real-thumbs-only.test.js`: 1 up and 2 down typed, plus 2 guessed ups, gives 33% approval, `guessedThumbs: 2`, and 3 ups with `strictHuman: false`.
6. Change the lesson-effect pieces. Add two tests to `tests/lesson-effect.test.js`: a word-matched repeat with no shared tag, and an agent-recorded mistake that counts as a repeat but not a thumb.
7. Add excluded stores and `tests/excluded-stores.test.js`. Cover a file entry with `~/`, a sibling folder with the same prefix staying listed, a nested store not registered, and the environment variable.
8. Run every gate test file (`tests/gate*`, `tests/gates-*`, `tests/catastrophic-*`, `tests/default-*`, `tests/claim-gate-*`): 461 passed on 1 Dec. Also run the promotion, feedback and status-line suites. The only failures are the ones already red on main in a container without `better-sqlite3`.
9. Release as a minor version. Write `~/workspace/projects` into `~/.thumbgate/excluded-stores.txt` on the owner's Mac, then re-run `thumbgate scorecard` there.

Rollback: revert the PR. No stored data changes shape. `guessedThumbs` is a new field, gates written with `hardDeny` keep working under the old threshold, and the excluded-stores file is ignored by older versions.
