# Refuse unproven sends as a person, block on one thumbs-down, and count repeats honestly

Status: revision 2, after comprehension round 1 (GO: 5 Major, 6 Nit) and adversarial round 1 (NO-GO: 4 Blockers, 6 Major, 5 Nit). Author: Claude (Elephant). Date: 1 Dec 2026. Base: origin/main 9fd2267 (the squash merge of PR #5513).
Brief: [concepts_brief.md](reviews/2026-12-01-as-user-sends-and-honest-repeats/concepts_brief.md). Owner of the repository and of every policy decision cited here: Igor Ganapolsky. The policy change in part 2 is recorded in [docs/decisions/2026-12-01-one-thumb-blocks.md](../decisions/2026-12-01-one-thumb-blocks.md).

Pull requests cited: #5424 (1 Dec 2026, only catastrophic gates block by default), #5497 (1 Dec 2026, a thumb attaches only to a command its rated turn ran), #5513 (1 Dec 2026, two thumbs-downs on one command make a tenant-scoped `hardDeny` gate).

## Overview

ThumbGate's proof scorecard (`scripts/proof-scorecard.js`, `thumbgate scorecard`) scored 35 of 100 on the owner's Mac on 1 Dec 2026. An outside review of the same numbers found that some of them flattered the product. This change has five parts:

1. A chat message posted with a person's own Teams or Slack account (a user token, a Graph chat send, or an MCP chat-send tool) is refused unless an evidence file was named for it in the last 5 minutes. The refusal is on the outbound floor (see Glossary), next to `outbound-email-send`. The file is fingerprinted. This design does not check that the file supports the message (see Accepted trade-offs).
2. One thumbs-down typed by the person on the command their rated turn ran makes a learned rule that refuses the next run of that command. Since #5513 it took two.
3. Default counts use only thumbs the person typed. Rows guessed from prompt history are reported apart as `guessedThumbs`, and they no longer count toward learned rules.
4. The lesson-effect metric counts a later thumbs-down that shares three or more specific words with the nearest lesson injected in the 7 days before it. It also counts the agent's own record of a mistake.
5. Folders the owner names (`~/.thumbgate/excluded-stores.txt`) are never listed, read or registered by any all-projects read, because the owner's employer work must never be read.

## Glossary

- **Gate**: a rule that the PreToolUse hook (`thumbgate gate-check`) checks before a tool call. Declarative gates live in `config/gates/default.json`; learned gates live in `auto-promoted-gates.json` in a feedback directory. Its action is `warn` or `block`.
- **Default hard block**: since #5424, a `block` gate refuses a call only if its id is in `DEFAULT_HARD_BLOCK_GATE_IDS` in `scripts/gates-engine.js`, or if it is a learned gate with `hardDeny: true`. Every other `block` gate is downgraded to a warning. The setting `THUMBGATE_HARD_BLOCK_GATES` (the "posture") can add ids to that list. It can never remove one.
- **Floor**: a gate in `UNCONDITIONAL_HARD_FLOOR_GATE_IDS` and `CATASTROPHIC_DECLARATIVE_GATE_IDS`. Floors are evaluated first, before any other gate and before the operator bypass, so a later allow cannot skip them. The **outbound floor** is the floors on messages that leave the machine: `outbound-email-send`, and now `outbound-message-as-user`.
- **Never-unblockable**: `isNeverUnblockable(id)` is true for floors, so `thumbgate unblock <id>` and owner overrides refuse them.
- **Condition and `unless`**: a gate with `unless: "<condition>"` is skipped while that condition is satisfied.
  - A condition is satisfied with the MCP tool `satisfy_gate`, or with `node scripts/gate-satisfy.js --gate <condition> --evidence <text or path>`.
  - The entry is stored in `gate-state.json` in the project's feedback directory. The project is resolved from the caller's `cwd`, the same way at satisfy time and at check time.
  - The entry lasts `TTL_MS` (5 minutes).
- **Claim gate**: the existing checks that ask for proof before an agent claims "done", "merged" or "deployed". Its proof is what the evidence file in part 1 is meant to hold.
- **Hold**: `thumbs-down-hold` in `scripts/send-gate.js`.
  - Right after a thumbs-down, the action the person rated is held until they say "go ahead" or give a thumbs-up.
  - It warns by default, and blocks when it is listed in `THUMBGATE_HARD_BLOCK_GATES`.
  - Releasing the hold does not touch learned gates.
- **Learned gate, `humanCount`, `hardDeny`**: `scripts/auto-promote-gates.js` groups thumbs-downs by the command they rated.
  - `humanCount` is the number of those thumbs-downs that came from the person.
  - At `humanCount >= HUMAN_BLOCK_THRESHOLD`, the group's gate is written with `action: "block"` and `hardDeny: true`.
  - Since #5513, `hardDeny` counts only for the tenant and feedback directory that wrote it (`HARD_DENY_GATE_KEYS`).
- **Self-Harness stage 3**: `safeRegressionCheck` in `scripts/auto-promote-gates.js`. A new block rule is replayed against past allowed calls. It drops to `warn` if it would have blocked more than `REGRESSION_FALSE_BLOCK_LIMIT` of them.
- **Inert-prose check**: `gateMatchesOwnContext`. It refuses a rule whose pattern cannot match the command it came from.
- **Canonical-retry pass**: `evaluateGates` may evaluate a call twice, once as written and once with its command unwrapped (`sh -c`, `eval`). For that reason a condition must not be consumed inside the check.
- **Typed thumb**: a feedback row with `reviewOrigin: "human"` that `isCountedHumanFeedback` (`scripts/human-feedback.js`) accepts.
  - It rejects rows tagged `claude-history-sync`, `auto-capture-fallback`, `auto-capture`, `auto-hook` or `automated`. Those rows were guessed from prompt text.
  - A **guessed thumb** is a human-origin row that it rejects.
- **Specific tag**: a tag not in `GENERIC_TAGS` (`scripts/lesson-effect.js`).
- **Specific word**: a word of 4 or more letters not in `TEXT_STOP` (`scripts/lesson-effect.js`). `TEXT_STOP` holds common English words plus `thumbs`, `down`, `reply`, `request`, `agent`, `claude` and `user`.
- **Scorecard bars** (`scripts/proof-scorecard.js`, `thumbgate scorecard`: 100 points over 9 bars). This document uses only these names:
  - bar 1, **repeat rate** (25 points, `computeRepeatRate`): the share of thumbed-down commands that ran again within the window;
  - bar 2, **checks from thumbs-downs** (20): the share of thumbs-downs that produced a check;
  - bar 3, **blocks later overridden** (10): the share of denies the person or agent overrode soon after, used as the false-block rate;
  - bar 5, **counter match** (5);
  - bar 7, **hook speed** (5): p95 hook latency.
- **Lesson-effect metric**: `computeLessonEffect` in `scripts/lesson-effect.js`. The status line and the weekly self-review show it as "same mistake came back after a lesson: N per 100 injections". It is a different number from bar 1.

## The Problem

1. **A message sent in the owner's name is only warned.**
   - `outbound-chat-send` in `config/gates/default.json` matches Teams Graph, Slack, Discord and Telegram sends. Its action is `warn`, and it is not a default hard block.
   - So an agent can post "all 8 PRs are merged" to a colleague as the owner with nothing checked. The outside review called this out as item 1.
   - Email already has a floor: `outbound-email-send` needs an admin approval bound to the message digest.
2. **A thumbed-down command comes back.**
   - Bar 1 read "8/18 came back (44.4%) ... ThumbGate stopped every try on 0 of 8".
   - A learned gate below the threshold warns, and a warned call that runs counts as a repeat.
   - Since #5513, two thumbs-downs from the person on one command make a `hardDeny` gate. The first repeat still runs.
3. **The approval rate was not the person's.**
   - `thumbgate stats` printed 27% approval, and the scorecard printed 52.7% lifetime, on the same machine.
   - `analyzeFeedback(..., { humanOnly: true })` kept every `reviewOrigin: "human"` row, guessed thumbs included. The status line already dropped them (`strictHuman`). The outside review counted 24 guesses out of 37.
   - The promotion code had the same gap: `humanCount` counted guessed rows, so a guessed thumbs-down could make a learned block.
4. **The lesson-effect metric said 0 per 100.**
   - `computeLessonEffect` counted a repeat only when a later thumbs-down shared a specific tag with the injected lesson. Typed thumbs rarely carry specific tags.
   - The agent's own `store-mistake` rows were never read.
   - So a mistake the agent repeated twice to the same person showed as 0 per 100.
5. **Employer work was read.**
   - The all-projects registry (`scripts/feedback-store-registry.js`) lists every store a capture ever touched.
   - The scorecard's own `listStores` also scans `<home>/<dir>/<repo>/.thumbgate`.
   - On 1 Dec a measurement run read `~/workspace/projects/.thumbgate`, which holds the owner's employer work. The owner forbade that.

## Goals

- Under default settings, `gate-check` denies the calls below and names `outbound-message-as-user`:
  - a shell command that POSTs to a Graph `/(chats|channels)/.../(messages|replies)` URL;
  - a shell command that POSTs to a Graph `$batch` URL whose body posts to such a path;
  - a shell command that runs `New-Mg*ChatMessage` or `mgc chats|teams ... messages create`;
  - a shell command that calls Slack `chat.postMessage`, `chat.scheduleMessage`, `chat.postEphemeral`, `chat.update` or `chat.meMessage` (as a URL, a `chat_*` SDK method, or `chat.postMessage(`) with a user token anywhere in the command (`xoxp-`, `xoxc-`, `SLACK_USER_TOKEN`, or `as_user=true`), in any order of token and URL;
  - an HTTP-request tool call with the same method, URL and headers;
  - an MCP tool named `mcp__<server>__<name>`, where the server contains `slack`, `teams`, `ms365`, `msgraph` or `microsoft365`, and the name contains `send`, `post`, `schedule` or `reply` followed by `message`, `chat` or `reply`.
- The deny is lifted only when, for the same project, `outbound_send_evidence` was satisfied in the last 5 minutes with `--evidence` naming a file that, at check time, has the same real path and SHA-256 as when it was satisfied.
- `thumbgate unblock outbound-message-as-user` is refused, like the other floors.
- Bot webhooks (Slack incoming webhooks, Teams connectors, Discord webhooks) keep today's warn-only behaviour.
- A command that only mentions an endpoint is not flagged. That covers a command whose program is `git`, `grep`, `echo`, `cat` or similar, an endpoint after `#`, and an endpoint in a heredoc body written to a file.
- After one typed thumbs-down on a command, the next PreToolUse check of that command is denied in a clean install. This holds after the person says "go ahead" to release the hold.
- A guessed thumbs-down alone creates no `hardDeny` gate.
- `analyzeFeedback(..., { humanOnly: true })` counts only typed thumbs unless the caller passes `strictHuman: false`, and it returns `guessedThumbs`.
- In the lesson-effect metric:
  - a later typed thumbs-down counts as a repeat of the nearest lesson injected in the 7 days before it, when they share at least 3 specific words;
  - an agent `store-mistake` row also counts, unless it is within 90 seconds of another one.
- A store under an excluded folder is never listed, read or registered by the registry, the scorecard, golden examples, lesson checks or the all-projects status line. This covers stores found by scan, by the registry or through a symlink, and a `~/.thumbgate/projects/<key>` store whose project is under the folder.
- Success measures:
  - Bar 1 on the owner's machine falls from 44.4% towards its 5% target within 30 days of release. Read it only once 20 or more thumbed-down commands fall in the window (today: 18).
  - Bar 3 stays under 2% (baseline 0.6%, 10 of 10 points, 1 Dec 2026).
  - The lesson-effect metric has no target in this change. It must stop reading 0 when a mistake recurs, which the tests check. Its level becomes a baseline for a later design.

## Non-Goals

- Checking that the evidence file supports the message's text.
- A check for every thumbs-down (bar 2) and hook latency (bar 7).
- Changing how agent-written lessons promote: they still need three occurrences (`BLOCK_THRESHOLD`).
- Deleting guessed thumbs. They stay in the log and in distillation.
- Making human provenance unforgeable (see Accepted trade-offs).

## Proposed design

### 1. `outbound-message-as-user`: a floor that an evidence file opens

A new declarative gate in `config/gates/default.json`, placed before `outbound-chat-send` so it matches first:

- `action: "block"`, `severity: "critical"`, `unless: "outbound_send_evidence"`, and a new field `unlessEvidenceFile: true`.
- Its message tells the agent to write its proof to a file, satisfy the condition with the `satisfy_gate` tool or `node scripts/gate-satisfy.js --gate outbound_send_evidence --evidence <absolute path>`, and send within 5 minutes without changing the file. It says that `thumbgate unblock` cannot lift it.

`pattern` is case-insensitive (an inline `(?i)`) and has two branches:

- **Command branch.** It is anchored at `^` and uses whole-command lookaheads, so token, method and URL can come in any order. It needs both of the following.
  - A POST marker anywhere in the command, one of:
    - `-X POST`, `--request POST`, `--method POST`, `-Method Post`;
    - `--data*`, `--json`, or `-d` / `-F` with or without a following space;
    - `.post(`, `"POST"`, a bare `POST`, or `method: 'post'`;
    - `New-Mg*ChatMessage`, `mgc chats|teams`, or a Slack `chat_*` SDK method.
  - A target, one of:
    - a Teams target: a Graph chat or channel messages or replies URL, `New-Mg*ChatMessage`, `mgc ... messages create`, or a `$batch` URL together with a chat or channel messages path;
    - a Slack target: one of the `chat.*` methods in Goals, together with a user token.
- **MCP branch**: the tool-name pattern in Goals.

Changes in `scripts/gates-engine.js`:

- **Id sets.** The id joins `DEFAULT_HARD_BLOCK_GATE_IDS`, `UNCONDITIONAL_HARD_FLOOR_GATE_IDS` and `CATASTROPHIC_DECLARATIVE_GATE_IDS` (Glossary: default hard block, floor, never-unblockable).
- **Request bodies.** The id joins `REQUEST_BODY_GATE_IDS`. For those gates, `buildMatchSurfaces` also builds one string, `"<tool name> <method> <url> <headers>"`. So an HTTP-request tool still matches when the method, the URL and an `Authorization: Bearer xoxp-` header are in separate fields.
- **Mention-only skip.** Before matching this gate on a shell command, `chatEndpointInRunningSegment(command)` must be true. It:
  1. returns false for a notes-only write (`isNotesOnlyWrite`);
  2. removes heredoc bodies fed to non-interpreters (`stripNonInterpreterHeredocBodies`);
  3. splits the command on `&&`, `||`, `;`, `|` and newlines;
  4. returns true only for a segment whose program is not in `MENTION_ONLY_PROGRAMS` (git, grep, rg, echo, printf, cat, sed, awk, head, tail, less, more, wc, ls, find, jq, gh and similar) and whose endpoint comes before any `#`.
- **Fingerprint at satisfy time.** `satisfyCondition` stores, for any evidence text, `evidenceFile = evidenceFileFingerprint(evidence, cwd)`.
  - The fingerprint is `{ path: realpath, size, sha256 }` when the evidence is a single-line path to a regular, non-empty file of at most 10 MB. A relative path resolves against the satisfy call's `cwd`.
  - Otherwise the fingerprint is `null`.
  - The MCP `satisfy_gate` passes `cwd: resolveWorkspaceCwd(args.cwd)`. `gate-satisfy.js` passes `process.cwd()`.
- **Check at send time.** `gateUnlessSatisfied(gate, options)` replaces the three `gate.unless && isConditionSatisfied(...)` checks, in `evaluateCatastrophicDeclarativeGate`, `evaluateGatesAsyncInner` and `evaluateGatesInner`.
  - Without `unlessEvidenceFile`, it returns exactly what `isConditionSatisfied` returned.
  - With it, `satisfiedEntry` reads the state once and checks the TTL. The gate opens only when `entry.evidenceFile` is present and the file at that real path still has the same SHA-256.
  - Any error returns false, which denies the call.
  - The entry is not consumed (Glossary: canonical-retry pass).

### 2. One typed thumbs-down blocks

The sequence after the change, in a clean install:

1. The person gives a thumbs-down on a turn. Since #5497, the thumb is attached only to a command that turn ran.
2. The hold starts on that action. `auto-promote-gates.js` writes a learned gate with `humanCount = 1`, `action: "block"` and `hardDeny: true`, after Self-Harness stage 3 and the inert-prose check.
3. The person says "go ahead". The hold is released. The learned gate is not.
4. The agent runs the command again, and the learned gate denies it. `thumbgate unblock <gate>` turns it into a timed, audited warning, which counts towards bar 3.

Changes in `scripts/auto-promote-gates.js`:

- `HUMAN_BLOCK_THRESHOLD` goes from 2 to 1.
- `humanCount` counts a row only when `reviewOrigin === "human"` and `isCountedHumanFeedback(entry)` is true.

An earlier code comment says that learned rules should warn ("you should not be blocked"); it sits in `scripts/gates-engine.js` near `DEFAULT_HARD_BLOCK_GATE_IDS`. It now names the `hardDeny` exception and links the decision record.

### 3. Real thumbs only

- `analyzeFeedback` with `humanOnly` filters with `isCountedHumanFeedback` unless `strictHuman === false`.
- It returns `guessedThumbs` (human rows minus counted rows), and `normalizeAnalysisShape` defaults it to 0.
- `selectDashboardFeedback` in `scripts/dashboard.js` applies the same filter.

### 4. Honest lesson-effect metric

- `scripts/prompt-lessons.js`: `logInjections` also writes `terms`, the first 16 specific words of the lesson text in text order (`promptTerms(lessonText(lesson)).slice(0, 16)`).
- `scripts/lesson-effect.js` keeps `terms` when reading injections and exports `textTerms`. Tag matching is unchanged. A word match:
  - needs `MIN_SHARED_TERMS = 3` shared words;
  - looks back only `WORD_MATCH_WINDOW_MS` (7 days);
  - marks only the nearest earlier injection, so one thumbs-down marks at most one injection by words.
- `scripts/statusline-human-counts.js` builds each thumbs-down's text from what went wrong, what to change and the rated reply.
  - The rated request is left out, because the lesson was chosen for sharing words with the request.
  - It also passes the agent's `store-mistake` rows from the current project's feedback directory. They are deduplicated within `CORROBORATION_MS` (90 s), and any within 90 s of a typed thumbs-down is dropped.
  - Those rows never enter thumb counts.

### 5. Excluded stores

Changes in `scripts/feedback-store-registry.js`:

- `excludedRoots(env)` reads roots from `~/.thumbgate/excluded-stores.txt` (one per line, `#` comments, `~` and `~/` expanded) and from `THUMBGATE_EXCLUDED_STORES` (comma-separated).
- `isExcludedStore(dir)` compares canonical paths: the realpath, lower-cased on darwin and win32. It is true in two cases:
  - the dir is under a root;
  - the dir is `~/.thumbgate/projects/<key>`, and `~/.thumbgate/cache/project-identity.json` maps that key to a cwd under a root (`excludedProjectKeys`).
- `listStores` drops excluded stores, and `registerStore` refuses them. Each write prunes excluded entries already in the registry file.
- `isExcludedTranscriptDir` matches a Claude transcript folder whose encoded name is, or starts with, an excluded root's encoding.

Every reader uses these:

- `scripts/proof-scorecard.js` `listStores` skips excluded real paths found by any route, including `THUMBGATE_AGGREGATE_ROOTS`. It also feeds `scripts/golden-examples.js` and `scripts/lesson-to-check.js`.
- The scorecard's thumb and audit loaders skip rows whose `projectKey` is excluded, and its transcript reader skips excluded transcript folders.
- `computeAllProjectsCounts` drops excluded dirs from `extraDirs` and filters rows by excluded project keys.

## Alternatives considered

- **Make `outbound-chat-send` itself a floor.** Rejected. It also matches bot webhooks, which CI and alerting use, and a blanket refusal would put bar 3 at risk. The outside review asked for sends "as Igor".
- **Use the email gate's digest-bound admin approval for chat.** Rejected for now. It needs a separately authenticated person for every message. The review asked for the claim gate's evidence, which an agent can produce on its own.
- **Accept any non-empty `--evidence` text.** Rejected. Free text ("I checked") is what the outside review objected to.
- **Accept any existing file without a fingerprint.** Rejected after adversarial round 1: the file could change, or be a different file at send time.
- **Consume the evidence after one send.** Rejected for this change, because of the canonical-retry pass. The 5-minute window is an accepted trade-off.
- **Keep two thumbs and make the first only a hold.** That has been the behaviour since #5513, and bar 1 measured 44.4% under it.
- **Count repeats by embedding similarity.** Rejected. It needs a model at hook time. Three shared specific words in a 7-day window is deterministic and cheap.

## Accepted trade-offs

- **The evidence file is not bound to the message.**
  - An agent can satisfy the condition with an unrelated file (for example `package.json`).
  - A stale file is accepted if it has not changed since satisfy time.
  - This still stops the failure the review saw, a send with nothing named, and the fingerprint plus the audit log let a reviewer open exactly what was named.
  - Binding file to text is a later design.
- **One satisfy covers any recipient in the project for 5 minutes.**
- **Some sends are not caught:**
  - writing a script to a file and then running it (`python send.py`);
  - a Slack user token in a variable with another name (`$TOKEN`), which falls through to the warn-only `outbound-chat-send`;
  - Slack `files.upload` or `files.completeUploadExternal` with an `initial_comment`.
- **`mcp__Slack__slack_send_message` is caught first by `outbound-email-send`**, because its name contains `_send_message`. That gate needs an admin approval, and an evidence file cannot open it. This is stricter than this design asks for, and it was already the behaviour before this change.
- **Human provenance can be forged through MCP.**
  - `adapters/mcp/server-stdio.js` stores `reviewOrigin: "human"` when the caller passes it together with the `user-prompt-thumbs` tag, so an agent could plant a typed thumb.
  - This design does not change that.
  - A hook-written nonce on the UserPromptSubmit path is a follow-up.
- **One typed thumbs-down can block a command the person meant only as a style remark.**
  - Stage 3, `thumbgate unblock` and bar 3 bound the cost.
  - If bar 3 rises above 2% without bar 1 improving, the owner's decision record says the threshold goes back to 2. That is a manual follow-up PR, not an automatic per-project switch.
- **Three shared words can link two unrelated thumbs-downs** on the same topic.
  - The window, the nearest-injection rule and leaving out the rated request limit this.
  - What remains overstates repeats, which errs towards the honest side.

## Files

Protected files (gate-logic area):

- `config/gates/default.json`: the new `outbound-message-as-user` gate.
- `scripts/gates-engine.js`: the changes below.
  - four id sets;
  - `evidenceFileFingerprint`, `satisfiedEntry`, `gateUnlessSatisfied` and `satisfyCondition`;
  - `buildMatchSurfaces`, `MENTION_ONLY_PROGRAMS` and `chatEndpointInRunningSegment`;
  - three call sites;
  - the comment above `DEFAULT_HARD_BLOCK_GATE_IDS`.

Other files:

- `adapters/mcp/server-stdio.js`: `satisfy_gate` passes `cwd`.
- `scripts/auto-promote-gates.js`: `HUMAN_BLOCK_THRESHOLD = 1`, `humanCount` counts typed thumbs only, and a `hardDeny` gate records its `humanCount`.
- `scripts/feedback-loop.js`, `scripts/dashboard.js`: real thumbs only, `guessedThumbs`.
- `scripts/prompt-lessons.js`, `scripts/lesson-effect.js`, `scripts/statusline-human-counts.js`: the lesson-effect metric.
- `scripts/feedback-store-registry.js`, `scripts/proof-scorecard.js`: excluded stores.
- `docs/decisions/2026-12-01-one-thumb-blocks.md`: the owner's decision for part 2.
- Copy that said two thumbs-downs: `public/demo.html`, `public/guide.html`, `public/learn/claude-ship-agent-pr-rules.html`, `docs/demo/thumbs-down-hold/README.md`.
- Tests: `tests/outbound-as-user-evidence.test.js`, `tests/real-thumbs-only.test.js`, `tests/excluded-stores.test.js`, `tests/lesson-effect.test.js`, `tests/dashboard.test.js`, `tests/thumbs-down-loop-e2e.test.js`, `tests/cursor-gate-path.test.js`, `tests/demo-page.test.js`, `tests/bulk-destroy-gates.test.js`, `tests/thumbs-down-enforcement.test.js`, `tests/teams-send-check.test.js`, `tests/trust8-false-blocks.test.js`, `tests/package-boundary.test.js`, and `package.json` (test lists).
- `.changeset/honest-numbers-and-as-user-sends.md`, `.changeset/one-thumb-blocks.md`.

## Detailed Implementation Plan

1. Add the gate object to `config/gates/default.json` before `outbound-chat-send`. `tests/gates-engine-pattern-compile.test.js` checks that the pattern compiles.
2. Change `scripts/gates-engine.js`:
   - add the id to the four sets;
   - add the fingerprint, entry and unless helpers next to `isConditionSatisfied`, and switch the three call sites;
   - extend `buildMatchSurfaces`;
   - add the mention-only skip in `matchGate`.
   
   In `adapters/mcp/server-stdio.js`, pass `cwd` to `satisfyCondition`.
3. Write `tests/outbound-as-user-evidence.test.js`. It runs the real `gate-check` hook in a temporary git project with default settings and a private state dir, and checks:
   - Denied, naming the gate: Teams Graph from curl, `az rest`, `Invoke-RestMethod` and a `node -e` fetch; `$batch`; `New-MgChatMessage`; Slack with the token before or after the URL; `-F token=xoxp-`; `xoxc-` in a query string; the Slack SDK `chat_postMessage`; an HTTP-request tool with the URL in a field and with a header token; a Teams MCP tool.
   - Still denied: a satisfy with free text, or with a missing file.
   - Allowed: a satisfy with a file, and a relative path resolved at satisfy time.
   - Denied again: the file was edited after the satisfy.
   - Only warns: a Slack incoming webhook.
   - Not flagged: `git commit -m` with a curl example, `grep ... # graph...`, and a `cat > notes.md` heredoc.
   - Floor: `isNeverUnblockable` and the default hard block are true for the id.
   
   Update `tests/teams-send-check.test.js`, `tests/trust8-false-blocks.test.js` and `tests/thumbs-down-enforcement.test.js`. Their Teams sends satisfy the condition with a file first, and `trust8` asserts the deny without it.
4. Set `HUMAN_BLOCK_THRESHOLD = 1` and the typed-only `humanCount`. Then:
   - Rewrite `tests/thumbs-down-loop-e2e.test.js`: one thumbs-down then "go ahead" leaves one `hardDeny` block gate and denies three later runs; a second thumbs-down keeps one gate.
   - In `tests/real-thumbs-only.test.js`, a guessed thumbs-down alone gives `humanCount` 0 and no `hardDeny`.
   - Update `tests/cursor-gate-path.test.js` (c), `tests/demo-page.test.js`, `tests/bulk-destroy-gates.test.js` and the four copy files.
   - Add the decision record and the code comment.
5. Change `analyzeFeedback` and `selectDashboardFeedback`. In `tests/real-thumbs-only.test.js`, 1 up and 2 down typed plus 2 guessed ups gives 33% approval and `guessedThumbs: 2`, and gives 3 ups with `strictHuman: false`.
6. Change the lesson-effect pieces. `tests/lesson-effect.test.js` covers:
   - a word-matched repeat with no shared tag;
   - an agent-recorded mistake that counts as a repeat but not as a thumb;
   - a thumbs-down matching three injections, which marks only the nearest one;
   - a thumbs-down 10 days after the only injection, which marks none.
7. Add excluded stores. `tests/excluded-stores.test.js` covers:
   - a `~/` file entry with a `#` comment;
   - a sibling folder with the same prefix staying listed;
   - a nested store not registered;
   - a store listed before the exclusion and dropped after it;
   - the scorecard's `listStores` dropping a store found by its home scan, and a `projects/<key>` store mapped to an excluded cwd;
   - `loadThumbs` skipping rows with an excluded `projectKey`, the transcript-folder check, and `computeAllProjectsCounts` given the excluded dir in `extraDirs`.
8. Run every gate test file (`tests/gate*`, `tests/gates-*`, `tests/catastrophic-*`, `tests/default-*`, `tests/claim-gate-*`), plus the promotion, feedback, status-line and package-boundary suites. The PR body quotes the run on this branch. Failures already red on main in a container without `better-sqlite3` (the SQLite fast-path and lesson-db tests) are listed there, not hidden.
9. Raise the package size limit in `tests/package-boundary.test.js` from 11.58 MB to 11.60 MB with a dated comment (measured 11,585,712 bytes).
10. Release as a minor version. Only after step 7 passes, write `~/workspace/projects` into `~/.thumbgate/excluded-stores.txt` on the owner's Mac without reading that folder. Then re-run `thumbgate scorecard` there.

## Rollback

Revert the PR. These parts need nothing more: `guessedThumbs` is a new field, and older versions ignore both the excluded-stores file and the `evidenceFile` entry in `gate-state.json`.

One thing does not revert by itself. Learned gates written with `hardDeny: true` from a single thumbs-down stay in `auto-promoted-gates.json` and keep blocking. To tell them apart, this change also stores `humanCount` on every gate it writes with `hardDeny` (`buildGate` and the warn-to-block upgrade in `scripts/auto-promote-gates.js`; `tests/thumbs-down-loop-e2e.test.js` asserts it is 1). Gates written before this change carry no `humanCount` and are left alone. To return to two-thumb behaviour, also run this for each feedback directory:

```
node -e "const f=process.argv[1],fs=require('fs');const j=JSON.parse(fs.readFileSync(f,'utf8'));for(const g of j.gates||[])if(g.hardDeny&&g.humanCount===1){delete g.hardDeny;g.action='warn';}fs.writeFileSync(f,JSON.stringify(j,null,2))" <dir>/auto-promoted-gates.json
```

Alternatively, run `thumbgate unblock <gate>` for each such gate.
