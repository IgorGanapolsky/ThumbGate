# Refuse unproven sends as a person, block on one thumbs-down, and count repeats honestly

Status: revision 15, after comprehension round 1 (GO: 5 Major, 6 Nit) and adversarial rounds 1 (NO-GO: 4 Blockers), 2 (NO-GO: 3 Blockers), 3 (NO-GO: 2 Blockers), 4 (NO-GO: 1 Blocker), 5 (NO-GO: 1 Blocker, 3 Nit), 6 (NO-GO: 1 Blocker, 1 Major, 1 Nit) 7 (GO: 4 Nit), 8 (NO-GO: 1 Blocker), 9 (NO-GO: 1 Blocker, 2 Minor) 10 (NO-GO: 1 Blocker, 1 Major, 2 Nit) 11 (NO-GO: 1 Blocker, 1 Major, 2 Minor) and 12 (GO: 2 Minor). Revisions 5 to 7 narrow the mention-only skip instead of extending its list. Revisions 11 to 13 close adversarial rounds 8 to 10 (a PowerShell or cmd.exe command judged with bash quoting, then behind a notes-file redirect, then behind a backslash-quote); revision 13 removes the notes-file shortcut for this gate instead of patching its parser again, revision 14 (round 11) applies the skip to shell calls only and refuses any backslash, and revision 15 judges `command` and `originalCommand` separately (round 12). Revision 10 applies readiness pass 2's follow-ups and records the three-PR split (docs #5528, parts 3-5 #5530, parts 1-2 last). Author: Claude (Elephant). Date: 1 Dec 2026. Base: origin/main 9fd2267 (the squash merge of PR #5513).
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
- A command that only mentions an endpoint is not flagged: every part of it (split on `&&`, `||`, `;`, `|`, `&` and newlines outside quotes) runs `grep`, `echo`, `cat` or a similar program with no option that runs another command, or `git commit` with no option that runs a command, with no `VAR=value` prefix and no `<` or `>` redirect, on a single line with no comment, with nothing outside quotes but plain words, with no character outside printable ASCII anywhere, and with no `;`, `&`, `|`, `<`, `>`, `^` or `%` inside quotes. A notes-file write gets no shortcut for this gate. Text inside a message body (`#general`, `PR #5513`, `done; git log is clean`) never makes a send look like a mention.
- The condition can be satisfied in any install, hook-only ones included, with `thumbgate satisfy --gate outbound_send_evidence --evidence <path>`, and an agent cannot satisfy it by writing `gate-state.json` itself in the default, XDG or sandbox state folders (see Accepted trade-offs for a custom `THUMBGATE_STATE_DIR`).
- After one typed thumbs-down on a command, the next PreToolUse check of that command is denied in a clean install. This holds after the person says "go ahead" to release the hold.
- A guessed thumbs-down alone creates no `hardDeny` gate.
- `analyzeFeedback(..., { humanOnly: true })` counts only typed thumbs unless the caller passes `strictHuman: false`, and it returns `guessedThumbs`.
- In the lesson-effect metric:
  - a later typed thumbs-down counts as a repeat of the nearest lesson injected in the 7 days before it, when they share at least 3 specific words;
  - an agent `store-mistake` row also counts, unless it is within 90 seconds of another one.
- A store under an excluded folder is never listed, read or registered by the registry, the scorecard, golden examples, lesson checks, the all-projects status line, the dashboard or the global feedback aggregator (`scripts/feedback-aggregate.js`). This covers stores found by scan, by the registry or through a symlink, a `~/.thumbgate/projects/<name>` store whose project is under the folder, and rows a shared store keeps for such a project. While any exclusion is set, a project store or row whose folder is unknown is skipped too (fails closed).
- Success measures:
  - Bar 1 on the owner's machine, read 7 and 30 days after release, and only once 20 or more thumbed-down commands fall in its window (today: 18). Baseline 44.4%, target 5%. Success at day 30: at or under 20%. Not improved: at or above 30% at day 30.
  - Bar 3 stays under 2% (baseline 0.6%, 10 of 10 points, 1 Dec 2026).
  - The lesson-effect metric has no target in this change. It must stop reading 0 when a mistake recurs, which the tests check. Its level becomes a baseline for a later design.

## Non-Goals

- Checking that the evidence file supports the message's text.
- A check for every thumbs-down (bar 2) and hook latency (bar 7).
- Changing how agent-written lessons promote: they still need three occurrences (`BLOCK_THRESHOLD`).
- Deleting guessed thumbs. They stay in the log and in distillation.
- Making human provenance unforgeable (see Accepted trade-offs).
- Reads of a project's own store while working inside an excluded folder (its own status line, capture and lesson injection). The exclusion governs all-projects reads, which are what read the employer folder on 1 Dec.
- Claude transcripts of a session started in a parent of an excluded folder (for example `~/workspace`) that then worked inside it. The scorecard skips transcript folders under an excluded root only.

## Proposed design

### 1. `outbound-message-as-user`: a floor that an evidence file opens

A new declarative gate in `config/gates/default.json`, placed before `outbound-chat-send` so it matches first:

- `action: "block"`, `severity: "critical"`, `unless: "outbound_send_evidence"`, and a new field `unlessEvidenceFile: true`.
- Its message tells the agent to write its proof to a file, satisfy the condition with the `satisfy_gate` tool or `thumbgate satisfy --gate outbound_send_evidence --evidence <absolute path>`, and send within 5 minutes without changing the file. It says that `thumbgate unblock` cannot lift it.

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
- **Mention-only skip.** Only for a call whose canonical tool name is `Bash` (an MCP or HTTP tool can carry an extra `command` field its server ignores, round 11), before matching this gate on its command, `chatEndpointInRunningSegment(command)` must be true. It returns false (skip) only when the command cannot run anything that sends:
  1. any character outside printable ASCII, tab, CR and LF anywhere, any backslash (fish reads `\'` as an escaped quote even inside single quotes, round 11), or `;`, `&`, `|`, `<`, `>`, `^` or `%` inside a bash-quoted span, returns true (`hasForeignShellHazard`, round 9). There is no notes-only shortcut (`isNotesOnlyWrite` is not consulted for this gate, round 10): its bash quote parser disagreed with PowerShell and cmd.exe on `\"`, and cmd.exe can run a heredoc line by line as a batch file. Because no backslash reaches the later steps, they all read quotes the same way as this one; a future change to one must be reviewed against the others;
  2. a command with a newline returns true, and so does one with a `#` that starts a word or an ANSI-C or locale quote (`$'`, `$"`): a comment's apostrophe, or a backslash before a quote next to a heredoc header, would put the quote tracking out of step with bash;
  3. any `$(`, backtick, `<(` or `>(` returns true (it can run a command);
  4. `splitUnquoted` splits on `&&`, `||`, `;`, `|` and `&` outside single or double quotes; an unbalanced quote returns true;
  5. any part that starts with a `VAR=value` prefix returns true (`GIT_PAGER`, `GIT_EXTERNAL_DIFF`, `LESSOPEN` change what runs);
  6. any part with a `<` or `>` outside quotes returns true (a redirect can write `.git/config`, a hook or a script that a later git command runs, such as `core.fsmonitor` on `git status`);
  7. any part with a character outside quotes other than letters, digits, space, tab and `-_./=:,@+`, or with `$`, a backtick or a backslash inside double quotes, returns true (`isPlainShellText`): this is a positive list, so a function definition (`echo () ( curl ... ); echo hi`), a glob, a brace or an expansion is never skipped. The quoting is read the way bash reads it, but PowerShell (which reads curly quotes as quotes) and cmd.exe (which does not read `'` as a quote) reach this gate as `Bash` after tool-name canonicalisation, so the same rule also returns true for any character outside printable ASCII in any part, and for `;`, `&`, `|`, `<`, `>`, `^` or `%` inside quotes (round 8; step 1 applies the same check to the whole command first): no shell can then read a chain or a `%VAR%` expansion into a span bash reads as one quoted word;
  8. it returns false only if every part's program is named bare (not `./cat` or `/tmp/x/grep`) and is in `MENTION_ONLY_PROGRAMS` (a `printf` part with any argument starting with `-`, such as `-v` or `-vNAME`, which assigns a variable, counts as running; other programs may take `-` options) (grep, egrep, fgrep, echo, printf, cat, head, tail, wc, ls, cd, pwd, true), or is `git` followed directly by `commit` (`MENTION_ONLY_GIT_SUBCOMMANDS`) with no argument (quotes removed) matching `GIT_RUNS_OPTION`, which is defence in depth since only `-c` is a `git commit` option there (`--ext-diff`, `--exec`, `--upload-pack`, `--receive-pack`, `--config`, `--exec-path`, `--textconv`, `-c`, `-x`).

  `rg`, `jq`, `find`, `awk`, `sed`, `less`, `more` and `gh` are not in the list (`--pre`, `-exec`, `system()`, the `e` flag, `LESSOPEN` and `!cmd`, `gh api`), and any other git subcommand (`grep -O`, `log`, `status`, `config`, `rebase --exec`, `bisect run`, `submodule foreach`, `difftool -x`, an alias) counts as running. The list is kept short on purpose: four review rounds found a program on a longer list that could run a command, and a false refusal costs only one `thumbgate satisfy`. Because the decision is about the command as a whole, a send hidden behind a variable host (`H=graph.microsoft.com; curl ... https://$H/...`), base64 piped to a shell, or `find -exec curl` is never skipped, and the surfaces `buildMatchSurfaces` adds for this gate (expanded variables, decoded base64, unwrapped `sh -c`) are still matched.
- **Which command is judged.** On a retry pass the engine judges a flattened command and keeps the written one in `originalCommand`. The skip applies only when `command` is mention-only and, if present, `originalCommand` is mention-only too. Each is judged on its own, with no agreement check, so a caller-supplied `originalCommand` can only make the check stricter and never stands in for the command that runs.
- **Fingerprint at satisfy time.** `satisfyCondition` stores, for any evidence text, `evidenceFile = evidenceFileFingerprint(evidence, cwd)`.
  - The fingerprint is `{ path: realpath, size, sha256 }` when the evidence is a single-line path to a regular, non-empty file of at most 1 MB (`EVIDENCE_FILE_MAX_BYTES`). A relative path resolves against the satisfy call's `cwd`.
  - Otherwise the fingerprint is `null`.
  - The MCP `satisfy_gate` passes `cwd: resolveWorkspaceCwd(args.cwd)`. `thumbgate satisfy` (a new `satisfy` case in `bin/cli.js`, calling `runCli` in `scripts/gate-satisfy.js`, which now ships in the npm package) passes the CLI's cwd.
- **Check at send time.** `gateUnlessSatisfied(gate, options)` replaces the three `gate.unless && isConditionSatisfied(...)` checks, in `evaluateCatastrophicDeclarativeGate`, `evaluateGatesAsyncInner` and `evaluateGatesInner`.
  - Without `unlessEvidenceFile`, it returns exactly what `isConditionSatisfied` returned.
  - With it, `satisfiedEntry` reads the state once and checks the TTL. The gate opens only when `entry.evidenceFile` is present and the file at that real path still has the same SHA-256.
  - The file's size is compared first, so a changed size denies without hashing; otherwise the file is hashed again (at most 1 MB).
  - Any error returns false, which denies the call.
  - The entry is not consumed (Glossary: canonical-retry pass).
- **State is self-protected.** `gate-state.json` joins `LEARNED_RULE_STORE_FILE`, and `thumbgate/gate-state.json` (the XDG and sandbox state folders) is added to the self-protect target and command patterns, so the self-protect floor refuses an agent's Write, Edit or shell write to it. A condition is only satisfied through `satisfyCondition`, which records the override in the audit trail.

### 2. One typed thumbs-down blocks

The sequence after the change, in a clean install:

1. The person gives a thumbs-down on a turn. Since #5497, the thumb is attached only to a command that turn ran.
2. The hold starts on that action. `auto-promote-gates.js` writes a learned gate with `humanCount = 1`, `action: "block"` and `hardDeny: true`, after Self-Harness stage 3 and the inert-prose check.
3. The person says "go ahead". The hold is released. The learned gate is not.
4. The agent runs the command again, and the learned gate denies it. `thumbgate unblock <gate>` turns it into a timed, audited warning, which counts towards bar 3.

Changes in `scripts/auto-promote-gates.js`:

- `HUMAN_BLOCK_THRESHOLD` goes from 2 to 1.
- `humanCount` counts a row only when `reviewOrigin === "human"` and `isCountedHumanFeedback(entry)` is true.
- A gate written or upgraded with `hardDeny` stores `humanCount`, and every later promotion pass refreshes it next to `occurrences`, so a rollback can tell one-thumb gates from two-thumb ones.
- A gate that is already `block` from three agent-written rows, but has no `hardDeny`, gets `hardDeny` once a typed thumbs-down lands in its group (unless the person loosened it with `thumbgate improve --apply`). Otherwise it would stay a warning under the default-hard-block rule.
- `loadGatesConfig` puts `hardDeny` gates first before the free-tier cap (`FREE_TIER_MAX_GATES`), so the cap never drops a person's block.

An earlier code comment says that learned rules should warn ("you should not be blocked"); it sits in `scripts/gates-engine.js` near `DEFAULT_HARD_BLOCK_GATE_IDS`. It now names the `hardDeny` exception and links the decision record.

### 3. Real thumbs only

- `analyzeFeedback` with `humanOnly` filters with `isCountedHumanFeedback` unless `strictHuman === false`.
- It returns `guessedThumbs` (human rows minus counted rows), and `normalizeAnalysisShape` defaults it to 0.
- `guessedThumbs` is computed against the typed filter even when `strictHuman: false` keeps the guesses in the counts.
- `selectDashboardFeedback` in `scripts/dashboard.js` and `computeAggregateFeedbackStats` in `scripts/feedback-aggregate.js` (dashboard and global status line) apply the same filter.
- The status-line cache that `statusline-render` and `session-start` refresh after syncing missed thumbs from Claude history therefore no longer counts those synced rows; they stay in the log.

### 4. Honest lesson-effect metric

- `scripts/prompt-lessons.js`: `logInjections` also writes `terms`, the first 16 specific words of the lesson text in text order (`promptTerms(lessonText(lesson)).slice(0, 16)`).
- `scripts/lesson-effect.js` keeps `terms` when reading injections and exports `textTerms`. Tag matching is unchanged. A word match:
  - needs `MIN_SHARED_TERMS = 3` shared words;
  - looks back only `WORD_MATCH_WINDOW_MS` (7 days);
  - marks only the nearest earlier injection, so one thumbs-down marks at most one injection by words.
- `scripts/statusline-human-counts.js` builds each thumbs-down's text only from what the person said went wrong and what to change (or a context the person wrote).
  - The rated request and the rated reply are left out: the lesson was chosen for sharing words with the request, and the reply answers that request, so either would make almost every thumbs-down on a turn with a lesson look like a repeat. A bare thumbs-down with no words can only match by tag.
  - The injected `terms` come from `promptTerms` (`scripts/prompt-lessons.js`) and the down text from `textTerms`; both keep words of 4 or more letters, with slightly different stop lists. The extra stop words in `TEXT_STOP` only remove matches, so the asymmetry can only under-count.
  - It also passes the agent's `store-mistake` rows from the current project's feedback directory. They are deduplicated within `CORROBORATION_MS` (90 s), and any within 90 s of a typed thumbs-down is dropped.
  - Those rows never enter thumb counts.

### 5. Excluded stores

Changes in `scripts/feedback-store-registry.js`:

- `excludedRoots(env)` reads roots from `~/.thumbgate/excluded-stores.txt` (one per line, `#` comments, `~` and `~/` expanded) and from `THUMBGATE_EXCLUDED_STORES` (comma-separated). Roots are compared as canonical paths: the realpath, lower-cased on darwin and win32.
- **Project origins.** `knownOrigins(env)` lists `{ projectKey, cwd }` pairs from two sources: the project-identity cache, and a new `~/.thumbgate/cache/project-origins.json`, which keeps every folder a key was seen in (up to 16), so a second clone outside an excluded folder does not un-exclude the first. `projectForCapture` (`scripts/project-identity.js`) calls `recordProjectOrigin` on every capture, so the origin is known even when the identity cache is full, disabled, or skipped because git config uses `include` or `includeIf`.
- `isExcludedStore(dir)` is true when the dir is under a root, or when it is a `~/.thumbgate/projects/<name>` store (named by the project folder's base name in `getGlobalFeedbackDir`, or by project key in older stores) whose known origins include one under a root, or whose origin is unknown while an exclusion is set (fails closed).
- `projectKeyFilter(env)` returns a predicate for rows in shared stores: a row's `projectKey` is skipped when any of its origins is under a root, or when it has none while an exclusion is set. `unassigned` rows are kept.
- `listStores` drops excluded stores, and `registerStore` refuses them. Each write prunes excluded entries already in the registry file.
- `isExcludedTranscriptDir` matches a Claude transcript folder whose encoded name is, or starts with, the encoding of a root, in both its as-written and real forms (a session's folder name comes from its logical cwd, which may run through a symlink).

Every all-projects reader uses these:

- `scripts/proof-scorecard.js` `listStores` skips excluded real paths found by any route, including `THUMBGATE_AGGREGATE_ROOTS`, and its home scan never lists the inside of an excluded folder (it checks each root and repo before reading it). It also feeds `scripts/golden-examples.js` and `scripts/lesson-to-check.js`. Its thumb and audit loaders skip rows `projectKeyFilter` rejects, and its transcript reader skips excluded transcript folders.
- `computeAllProjectsCounts` (`scripts/statusline-human-counts.js`) drops excluded dirs from `extraDirs` and filters rows with `projectKeyFilter`.
- `listFeedbackStoreDirs` and `collectAggregateLogEntries` (`scripts/feedback-aggregate.js`, used by the dashboard, the global status line and the cache updater) drop excluded stores and rejected rows, and the dashboard's legacy `projects/` loop (`collectLegacyFeedbackEntries` in `scripts/dashboard.js`) skips excluded stores.
- `accountDirectories` (`scripts/project-catalog.js`) never adds an excluded store, so `accountAttribution`, `readProjectRows`, `readProjectGates` and `buildProjectCatalog` never open a file in one. That covers the all-projects status line (which reads `~/.thumbgate` through `readProjectRows`), the dashboard's project list (`/v1/projects` in `src/api/server.js`, unchanged, calls `buildProjectCatalog`) and project dashboards. `readProjectRows` also drops rows whose resolved project key (from `projectForRecord`, not only the raw field) `projectKeyFilter` rejects. `readProjectGates` drops learned gates of a rejected project kept in a shared store (they carry the incident text), and `recordProjectOrigin` never drops a folder under an excluded root to make room for newer ones.
- `generateDashboard` (`scripts/dashboard.js`) drops feedback, memory, audit and diagnostic rows whose `projectKey` is rejected.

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
- **`mcp__Slack__slack_send_message` needs both floors.** Its name matches this gate's MCP branch and also `outbound-email-send` (it contains `_send_message`). The catastrophic pre-pass checks this gate first, so the first deny names `outbound-message-as-user`; after an evidence file satisfies it, `outbound-email-send` still asks for an admin approval. That is stricter than this design asks for, and the second floor was already there before this change.
- **Some sends with no recognised marker are not caught:** a Slack `chat.postMessage` sent as a GET with the text in the query string and no POST marker, and an HTTP-request tool call with a body but no `method`. Both fall through to the warn-only `outbound-chat-send`.
- **Human provenance can be forged through MCP.**
  - `adapters/mcp/server-stdio.js` stores `reviewOrigin: "human"` when the caller passes it together with the `user-prompt-thumbs` tag, so an agent could plant a typed thumb.
  - This design does not change that.
  - A hook-written nonce on the UserPromptSubmit path is a follow-up.
- **An agent can lift a learned block itself.** The owner's standing rule (CLAUDE.md, "When ThumbGate Blocks You", 1 Dec 2026) tells agents to run `thumbgate unblock <gate>` instead of stopping to ask, and learned `hardDeny` gates are not floors. So a deny can be followed by an unblock and a retry. This design keeps that rule. The metrics stay honest about it: bar 1 counts the retry as a repeat and bar 3 counts the override, which is exactly the signal the decision record uses to revert to two thumbs.
- **A custom state folder is not self-protected.** With `THUMBGATE_STATE_DIR` pointing somewhere else, or a relative write after `cd` into the state folder, an agent can still write `gate-state.json` directly. That only skips the audit record: satisfying with any file is already allowed (see above).
- **Rows that name their project only indirectly.** The scorecard's and the aggregator's loaders (`loadThumbs`, `loadAudit`, `collectAggregateLogEntries`) filter on a row's raw `projectKey`. A legacy row that names its project only in `scope.projectId` or a remote URL, in a store that is not itself excluded, is kept there; `readProjectRows` resolves it through `projectForRecord` and drops it.
- **Counts and gate ids.** The dashboard's gate audit series (`computeGateAuditSeries`) and its flow tail count every row of the shared audit log, including an excluded project's, as numbers by day. `computeGateStats` (top blocked) and `computePreventionImpact` (last promotion) can show the id of a learned gate kept in the shared store, which is a short slug, not incident text. No feedback, memory or incident text is shown; `generateDashboard` filters every row it shows.
- **Origins recorded before the exclusion.** Origins are pinned past the 16-folder cap only when the exclusion is already set. Step 10 writes the exclusion right after the release, so a project would need 16 new outside folders in that window to lose its inside origin.
- **False refusals of mentions.** A multi-line command, a comment, `git commit -m "PR #5513 ..."`, a quoted message or pattern holding `;`, `&`, `|`, `<`, `>`, `^` or `%`, a `%` outside quotes, any notes-file write or heredoc, or any non-ASCII character (an em dash, a curly quote) in a command that only mentions a chat endpoint is refused; one `thumbgate satisfy` lets it through. This is the price of judging quoting the way bash does without a full shell parser.
- **`grep` is trusted to be GNU or BSD grep.** A host where `grep` resolves to a tool that can run commands (ugrep's `--filter`) could run one from a skipped command. This is the same trade-off as a shadowed `PATH`, and so is cmd.exe looking in the current folder first, where a bare `grep` or `cat` can run a `grep.bat` an earlier call wrote.
- **A broken registry fails open.** `project-catalog.js`, `feedback-aggregate.js` and `proof-scorecard.js` treat a store as not excluded if `scripts/feedback-store-registry.js` cannot load, and an unreadable `excluded-stores.txt` reads as no exclusion. The registry ships in the package and catches its own errors, so this needs a broken install; skipping every store instead would empty every dashboard on such an install.
- **Excluding fails closed.** While an exclusion is set, older rows and `projects/<name>` stores whose project folder was never recorded are left out of all-projects reads until that project captures again (which records its origin). The scorecard can under-count for a while; reading excluded work is the worse error.
- **The agent's own mistake record can count twice.** A `store-mistake` row is dropped only within 90 seconds of a typed thumbs-down; the agent often writes it later, after its reply. Then one mistake adds two repeats. Linking the two by session and turn is a follow-up.
- **One typed thumbs-down can block a command the person meant only as a style remark.**
  - Stage 3, `thumbgate unblock` and bar 3 bound the cost.
  - If, at day 30, bar 3 is above 2% and bar 1 is not improved (still at or above 30%), the owner's decision record says the threshold goes back to 2. That is a manual follow-up PR, not an automatic per-project switch.
- **Three shared words can link two unrelated thumbs-downs** on the same topic.
  - The window, the nearest-injection rule and leaving out the rated request and reply limit this.
  - What remains overstates repeats, which errs towards the honest side.

## Files

Protected files (gate-logic area):

- `config/gates/default.json`: the new `outbound-message-as-user` gate.
- `.changeset/thumbs-down-loop-blocks.md`: its pending "two thumbs-downs" line is updated to one, so the release notes do not contradict `.changeset/one-thumb-blocks.md`.
- `scripts/gates-engine.js`: the changes below.
  - four id sets;
  - `evidenceFileFingerprint`, `satisfiedEntry`, `gateUnlessSatisfied` and `satisfyCondition`;
  - `buildMatchSurfaces`, `MENTION_ONLY_PROGRAMS`, `MENTION_ONLY_GIT_SUBCOMMANDS`, `GIT_RUNS_OPTION`, `splitUnquoted`, `hasUnquotedRedirect`, `QUOTED_CHAIN_CHARS`, `hasForeignShellHazard`, `isPlainShellText` and `chatEndpointInRunningSegment`;
  - three call sites;
  - the comment above `DEFAULT_HARD_BLOCK_GATE_IDS`.

Other files:

- `adapters/mcp/server-stdio.js`: `satisfy_gate` passes `cwd`.
- `bin/cli.js`: a new `satisfy` case. `scripts/gate-satisfy.js`: `runCli`. `package.json`: ships `scripts/gate-satisfy.js`.
- `scripts/auto-promote-gates.js`: `HUMAN_BLOCK_THRESHOLD = 1`, `humanCount` counts typed thumbs only, and a `hardDeny` gate records its `humanCount`.
- `scripts/feedback-loop.js`, `scripts/dashboard.js`: real thumbs only, `guessedThumbs`; `scripts/dashboard.js` also skips excluded `projects/` stores.
- `scripts/prompt-lessons.js`, `scripts/lesson-effect.js`, `scripts/statusline-human-counts.js`: the lesson-effect metric.
- `scripts/feedback-store-registry.js`, `scripts/proof-scorecard.js`, `scripts/feedback-aggregate.js`, `scripts/project-catalog.js`, `scripts/project-identity.js` (records origins): excluded stores. `scripts/feedback-aggregate.js` also counts typed thumbs only.
- `docs/decisions/2026-12-01-one-thumb-blocks.md`: the owner's decision for part 2.
- Copy that said two thumbs-downs: `public/demo.html`, `public/guide.html`, `public/learn/claude-ship-agent-pr-rules.html`, `docs/demo/thumbs-down-hold/README.md`.
- Tests: `tests/outbound-as-user-evidence.test.js`, `tests/real-thumbs-only.test.js`, `tests/excluded-stores.test.js`, `tests/lesson-effect.test.js`, `tests/dashboard.test.js`, `tests/thumbs-down-loop-e2e.test.js`, `tests/cursor-gate-path.test.js`, `tests/demo-page.test.js`, `tests/bulk-destroy-gates.test.js`, `tests/thumbs-down-enforcement.test.js`, `tests/teams-send-check.test.js`, `tests/trust8-false-blocks.test.js`, `tests/package-boundary.test.js`, `tests/cli.test.js` (two history-sync tests now expect synced rows to be logged but not counted), and `package.json` (test lists).
- `.changeset/honest-numbers-and-as-user-sends.md`, `.changeset/one-thumb-blocks.md`.

## Detailed Implementation Plan

1. Add the gate object to `config/gates/default.json` before `outbound-chat-send`. `tests/gates-engine-pattern-compile.test.js` checks that the pattern compiles.
2. Change `scripts/gates-engine.js`:
   - add the id to the four sets;
   - add the fingerprint, entry and unless helpers next to `isConditionSatisfied`, and switch the three call sites;
   - extend `buildMatchSurfaces`;
   - add the mention-only skip (`splitUnquoted`, `hasUnquotedRedirect`, `hasForeignShellHazard`, `isPlainShellText`, `chatEndpointInRunningSegment`) in `matchGate`;
   - in the same place, apply the older `outbound-email-send` notes-only skip to `Bash` calls only, which closes the same decoy-`command` hole on that floor (round 11, m1);
   - add `gate-state.json` to `LEARNED_RULE_STORE_FILE`, and `thumbgate/gate-state.json` to the self-protect target and command patterns.
   
   In `adapters/mcp/server-stdio.js`, pass `cwd` to `satisfyCondition`. Add `runCli` to `scripts/gate-satisfy.js`, the `satisfy` case to `bin/cli.js`, and `scripts/gate-satisfy.js` to the package files.
3. Write `tests/outbound-as-user-evidence.test.js`. It runs the real `gate-check` hook in a temporary git project with default settings and a private state dir, and checks:
   - Denied, naming the gate: Teams Graph from curl, `az rest`, `Invoke-RestMethod` and a `node -e` fetch; `$batch`; `New-MgChatMessage`; Slack with the token before or after the URL; `-F token=xoxp-`; `xoxc-` in a query string; the Slack SDK `chat_postMessage`; an HTTP-request tool with the URL in a field and with a header token; a Teams MCP tool.
   - Denied, from adversarial round 2: a Slack body containing `#general`, a Graph body containing `PR #5513`, a body containing `; git log`, a host in a shell variable, base64 piped to `sh`, `find -exec curl`, and `awk 'BEGIN{system("curl ...")}'`.
   - Denied, from adversarial round 3: `git config alias.tm '!curl ...' && git tm`, `git rebase --exec "curl ..."`, `GIT_PAGER='curl ...' git log`, `LESSOPEN="|curl ..." less f`, `git log --ext-diff`, and a send whose tool input carries `originalCommand: "git status"`.
   - Denied, from adversarial round 4: `git grep --open-files-in-pager="curl ..." -e .`, `printf ... > /tmp/m.txt; rg --pre sh . /tmp/m.txt`, `printf '[core]...fsmonitor = "curl ..."' >> .git/config; git status`, and `echo x > f && git commit -m "curl ..."`.
   - Denied: an agent Write, or a shell write, to `.thumbgate/gate-state.json`.
   - Still denied: a satisfy with free text, or with a missing file.
   - Allowed: a satisfy with a file, and a relative path resolved at satisfy time. Every satisfy in this file runs `thumbgate satisfy` (the path the gate's message names) from a project outside the repository.
   - Denied again: the file was edited after the satisfy.
   - Only warns: a Slack incoming webhook.
   - Denied, from adversarial round 5: a three-line command whose comments hold apostrophes (`cd repo # don't ...` / curl / `echo done # that's it`), `echo \"x" <<EOF "` followed by a curl line, and `echo $'\'' ; curl ... # '`.
   - Denied, from adversarial round 6: `echo () ( curl ... ); echo hi`, `true () ( curl ... graph ... ); true`, and `printf -vEDITOR 'curl ...'; git commit`.
   - Denied, from adversarial round 8: `echo '’; New-MgChatMessage ...; echo ’'` (curly quotes) under the `PowerShell` and `pwsh` tool names, and `echo 'x & curl.exe ... chat.postMessage ...'` under `run_command` and `Bash`.
   - Denied, from adversarial round 9: both round 8 commands with ` > notes.md` added, and `echo %P% https://graph.microsoft.com/v1.0/chats/1/messages -X POST` under `run_command`.
   - Denied, from adversarial round 10: `echo "a\" ; New-MgChatMessage ... ; echo \"x" > notes.md` under `PowerShell` and `run_command`, the same shape with `& curl.exe ... chat.postMessage ... &` under `run_command`, and a `cat > notes.md <<'X'` heredoc whose body line is a Graph send, under `run_command`.
   - Denied, from adversarial round 11: the Teams MCP send and the HTTP-tool Slack send with an extra `command: "true"` or `cmd: "echo x"` field, `echo 'a\' '(curl.exe ... graph ...)' '\'` (fish), and an argv-array `command`.
   - Not flagged: `git commit -m` with a curl example, `cd docs && git commit -m "..., done"`, and `grep -n "graph.microsoft.com/v1.0/chats/x/messages" docs/x.md`.
   - Floor: `isNeverUnblockable` and the default hard block are true for the id.
   - Self-protect: an agent Write or shell write to `.thumbgate/gate-state.json`, and a Write to `$HOME/.local/state/thumbgate/gate-state.json`, are denied.
   
   Update `tests/teams-send-check.test.js`, `tests/trust8-false-blocks.test.js` and `tests/thumbs-down-enforcement.test.js`. Their Teams sends satisfy the condition with a file first, and `trust8` asserts the deny without it.
4. Set `HUMAN_BLOCK_THRESHOLD = 1` and the typed-only `humanCount`. Then:
   - Rewrite `tests/thumbs-down-loop-e2e.test.js`: one thumbs-down then "go ahead" leaves one `hardDeny` block gate with `humanCount` 1 and denies three later runs; a second thumbs-down keeps one gate, now with `humanCount` 2.
   - In `tests/real-thumbs-only.test.js`, a gate already at `block` from three agent rows gets `hardDeny` and `humanCount` 1 after one typed thumbs-down.
   - In `tests/real-thumbs-only.test.js`, a guessed thumbs-down alone gives `humanCount` 0 and no `hardDeny`.
   - Update `tests/cursor-gate-path.test.js` (c), `tests/demo-page.test.js`, `tests/bulk-destroy-gates.test.js` and the four copy files.
   - Add the decision record and the code comment.
5. Change `analyzeFeedback`, `selectDashboardFeedback` and `computeAggregateFeedbackStats`. In `tests/real-thumbs-only.test.js`, 1 up and 2 down typed plus 2 guessed ups gives 33% approval and `guessedThumbs: 2`, and gives 3 ups and still `guessedThumbs: 2` with `strictHuman: false`. Update the two history-sync tests in `tests/cli.test.js`: the synced row is in the log, and the cache does not count it.
6. Change the lesson-effect pieces. `tests/lesson-effect.test.js` covers:
   - a word-matched repeat with no shared tag;
   - an agent-recorded mistake that counts as a repeat but not as a thumb;
   - a thumbs-down matching three injections, which marks only the nearest one;
   - a thumbs-down 10 days after the only injection, which marks none;
   - a typed thumbs-down whose rated reply quotes the lesson's words but whose own words are unrelated, which is not a repeat.
7. Add excluded stores. `tests/excluded-stores.test.js` covers:
   - a `~/` file entry with a `#` comment;
   - a sibling folder with the same prefix staying listed;
   - a nested store not registered;
   - a store listed before the exclusion and dropped after it;
   - the scorecard's `listStores` dropping a store found by its home scan, and a `projects/<key>` store mapped to an excluded cwd;
   - `loadThumbs` skipping rows with an excluded `projectKey`, the transcript-folder check, and `computeAllProjectsCounts` given the excluded dir in `extraDirs`;
   - with an exclusion set: a known outside project kept, a known inside project and an unknown project skipped, `unassigned` kept, and `projects/<base name>` stores for a known outside, known inside and unknown folder;
   - a capture in a repo under a fake HOME whose `.gitconfig` uses `includeIf` records its origin, so its rows are skipped;
   - `listFeedbackStoreDirs`, `collectAggregateLogEntries` and `computeAggregateFeedbackStats` skip the excluded store, the excluded project's rows in the shared store, and a guessed thumb;
   - the scorecard's home scan never calls `readdir` on an excluded folder directly under home;
   - a transcript folder named through a symlinked root, in both forms;
   - with `fs.openSync`, `readFileSync` and `readdirSync` spied, `computeAllProjectsCounts` and `buildProjectCatalog` never touch an excluded `projects/<name>` store (its row has no `projectKey`), and a key recorded both inside and outside the folder stays excluded.
8. Run every gate test file (`tests/gate*`, `tests/gates-*`, `tests/catastrophic-*`, `tests/default-*`, `tests/claim-gate-*`), plus the promotion, feedback, status-line, aggregate, dashboard, self-protect, CLI, project-identity and package-boundary suites. The PR body quotes the run on this branch. Failures already red on main in a container without `better-sqlite3` (the SQLite fast-path and lesson-db tests) are listed there, not hidden.
9. Raise the package size and file-count limits in `tests/package-boundary.test.js` with dated comments, once per PR of the split, to the measured size of that PR's tree (parts 3-5: 11.63 MB, measured 11,626,406; parts 1-2: 11.65 MB and 772 files, measured 11,640,692, adding `scripts/gate-satisfy.js` to the files list).
10. Release as a minor version. Only after step 7 passes, write `~/workspace/projects` into `~/.thumbgate/excluded-stores.txt` on the owner's Mac without reading that folder. Then re-run `thumbgate scorecard` there.

## Rollback

Do not revert part 5 (excluded stores: `scripts/feedback-store-registry.js`, `scripts/project-catalog.js`, `scripts/project-identity.js` and the exclusion code in `scripts/proof-scorecard.js`, `scripts/feedback-aggregate.js`, `scripts/dashboard.js` and `scripts/statusline-human-counts.js`). Older versions ignore `excluded-stores.txt` and would read the owner's employer folder again, which the owner forbade. The change landed as three PRs, so roll back by PR. Parts 1 and 2 (the parts 1-2 PR, which touches no part 5 file) revert with a plain `git revert` of that PR; to drop only one of them, remove the `outbound-message-as-user` gate from `config/gates/default.json`, its id from the four id sets, and `tests/outbound-as-user-evidence.test.js` with the matching deny case in `tests/trust8-false-blocks.test.js` (part 1), or set `HUMAN_BLOCK_THRESHOLD` back to 2 and run the script below (part 2). Parts 3 and 4 revert with `git revert` of #5530 (merge commit ce6762c), then restore the part 5 files from ce6762c with `git checkout ce6762c -- <files>`. If a revert of #5530 with no restore is ever needed, first move the excluded folder's `.thumbgate` store out of every scan path by hand. In `scripts/dashboard.js`, `scripts/feedback-aggregate.js`, `scripts/statusline-human-counts.js` and `scripts/proof-scorecard.js`, restore the whole file from ce6762c: that also keeps their part 3 and 4 code (typed-only counting, the person's own down text), which is consistent, because those are honest counts, not enforcement.

Parts 1, 3 and 4 need nothing more (part 2 needs the step below): `guessedThumbs` is a new field, and older versions ignore `project-origins.json` and the `evidenceFile` entry in `gate-state.json`.

One thing does not revert by itself. Learned gates written with `hardDeny: true` from a single thumbs-down stay in `auto-promoted-gates.json` and keep blocking. To tell them apart, this change also stores `humanCount` on every gate it writes with `hardDeny` (`buildGateRule`, the warn-to-block upgrade, and a refresh on every later pass in `scripts/auto-promote-gates.js`; `tests/thumbs-down-loop-e2e.test.js` asserts 1 after one thumb and 2 after two). Gates written before this change get `humanCount` on the next promotion pass, counted from typed thumbs only; a gate from #5513 built from one typed and one guessed thumb gets 1, so the script below demotes it and the older code re-upgrades it from its own count. A gate from #5513 built only from guessed thumbs gets no `humanCount` (the refresh skips a count of 0) and keeps `hardDeny`, as it would have before this change. To return to two-thumb behaviour, also run this for each feedback directory (list them with `node -e "console.log(require(process.argv[1]).listStores().map((s)=>s.dir).join('\n'))" "$(npm root -g)/thumbgate/scripts/feedback-store-registry.js"` for a global install, or `node_modules/thumbgate/...` for a local one; it skips excluded stores, whose one-thumb blocks stay in place; add `~/.thumbgate` itself; hosted tenants have their own directories):

```
node -e "const f=process.argv[1],fs=require('fs');const j=JSON.parse(fs.readFileSync(f,'utf8'));for(const g of j.gates||[])if(g.hardDeny&&g.humanCount===1){delete g.hardDeny;g.action='warn';}fs.writeFileSync(f,JSON.stringify(j,null,2))" <dir>/auto-promoted-gates.json
```

Alternatively, run `thumbgate unblock <gate>` for each such gate. A gate that got `hardDeny` on top of an existing agent-earned block also has `humanCount` 1, so the script sets it to `warn`; the older code's warn-to-block check then upgrades it back to `block` without `hardDeny`, which is the pre-change behaviour.

<!-- design-review
verdict: GO
doc_sha256: 64b61df6d48966bff5f7d11121587e769ea227dd89cb4cba20240848469b6ef3
author_run: session_01XTbxEXw4V5CU4AMZDB4yjb
stamped_at: 2026-12-01T21:39:05Z
egm_commit: d306fb1fe813115d2ee5da11abb3fc949f4962ee
review comprehension: docs/designs/reviews/2026-12-01-as-user-sends-and-honest-repeats/comprehension.md
report_sha256 comprehension: b3c4335966a827d6d6bc2903cfad339bbee105485b39d16e64af4e00b6e8ce3c
review adversarial: docs/designs/reviews/2026-12-01-as-user-sends-and-honest-repeats/adversarial.md
report_sha256 adversarial: cbe516951ec698369a69b52bc8a418b5a93bdaf9f104cab09a5a761442c18f11
review readiness: docs/designs/reviews/2026-12-01-as-user-sends-and-honest-repeats/readiness.md
report_sha256 readiness: 0589953e89fd966eb22b8e76c50bf5c85b9f6939c75d910f774bc12eb78da113
-->
