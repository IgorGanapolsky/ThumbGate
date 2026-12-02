# Approve-once for look-alike secrets

Status: implemented with this doc, draft 13 (after five comprehension reviews, nine adversarial reviews and three readiness reviews). Author: Claude (thread "Make
ThumbGate lessons actually useful"). Brief: `docs/designs/reviews/2026-12-02-secret-approve-once/concepts_brief.md`.

Glossary. "The person" is the human at the keyboard, never the agent. "Cursor" is the Cursor editor, whose agent
reported this. The "secret-exfiltration gate" is `evaluateSecretGuard` in `scripts/gates-engine.js`. "Advisory path"
is `evaluateSecretAdvisory`, which already turns some heuristic matches into warnings. "Tenant scope" is the hosted
multi-tenant server (`tenantDataScope()`), where no person sits at a prompt. The "override audit log" is
`audit-trail.jsonl`, written by `scripts/override-audit.js`. "Sonar" is the optional Sonar secret provider.
"Person-only channel" is the hook's top-level `systemMessage` in Claude Code and `user_message` in Cursor: the host
shows it to the person, and the model is not given it (`scripts/first-block-upsell.js` relies on the same split).
Hosts may still write it to a transcript file on disk (see the threat model). The "hard floor" is the set of checks
in `gates-engine.js` (`runHardFloor`, `evaluateUnconditionalHardFloorRaw`) that deny whatever the enforcement mode:
secrets, self-protection of ThumbGate's own files, catastrophic commands, canaries. A finding is "advisory" when the
advisory path marked it `advisory: true` (a heuristic match in a file that is only read locally); it already only
warns. ThumbGate has two PreToolUse entry points that can both be installed in Claude Code: "`gate-check`" is the
`thumbgate gate-check` command (`scripts/gate-check-core.js`), which reads the hook payload on stdin and prints the
verdict; "the plugin hook" is `scripts/hook-pre-tool-use.js`, installed by the Claude Code plugin. Both call the same
hard floor. "`thumbgate_host`" is a field that a ThumbGate host adapter adds to the hook payload to name the host
(today only the Cursor adapter and the Pax adapter, `scripts/pax-hook-gate.js`, set it); because a caller can write any field into stdin JSON, it is never
trusted to grant a code channel. The "prompt guard" is `evaluatePromptGuard` in the prompt hook, which stops a typed
prompt that itself contains a secret. The "grant message" is the line the prompt hook prints after a grant (in
Claude Code the agent reads it). A "live entry" is a pending entry within its 30 minutes or a granted, unused entry
within its 10 minutes; "pause" is the state after five misses (below). The "session id" is the hook payload's
`session_id` in Claude Code and the `conversation_id` in Cursor (the Cursor adapter copies it into `session_id`).

## Problem

The secret-exfiltration gate hard-denies a tool call whose input looks like it carries a secret. It has no approve
path: `npx thumbgate unblock` refuses secret gates on purpose, because an agent can run the CLI. On 2 Dec 2026 Cursor
reported that a value which only looks like a secret, such as an ARN or a client id, stops the work and the agent
cannot continue even after the person says yes. The common case is an AWS Secrets Manager ARN:
`arn:aws:secretsmanager:us-east-1:123456789012:secret:prod/app-AbCd…` reads as `secret:<long value>` to the generic
"Likely secret assignment" heuristic (`generic_assignment`).

## Goals and non-goals

Goals: (1) the generic heuristic stops flagging matches inside an AWS ARN (`arn:aws:`, `arn:aws-cn:`, `arn:aws-us-gov:`); (2) for the remaining heuristic matches, the person can let one exact call
through once by typing a short code in chat; the grant expires; every grant and use is logged.

Threat model. ThumbGate's secret gate stops a mistaken or over-eager agent from sending a secret in the text of a
call. It is not a sandbox against an agent that runs arbitrary code to defeat it: such an agent can already encode a
secret past any text scanner, and could also write the approvals file through an interpreter the shell patterns do
not see. Approve-once is designed so that, within this model, the agent cannot approve its own call through any
path ThumbGate offers (deny reason, CLI, file edits the hard floor sees). Outside the model: an agent that reads the
host's transcript file to find the code shown to the person, then runs the prompt-hook CLI with it; an agent that
hand-writes a grant into ThumbGate's state (a grant is a JSON entry the agent could compute, since the file sits under
the same OS user) by any route the hard floor does not see, such as an interpreter. Shell and Write-tool writes to any
file named `secret-approvals.json`, `secret-approvals.json.lock` or under `secret-approvals.used/`, in any folder, are
denied (the names are unique to this feature, so `cd`-relative, variable and custom-state-dir paths are covered).
A protected-action approval (`approve_protected_action`, which the agent can call itself, or a `protectedApprovals`
entry written into `governance-state.json`) lifts other self-protect denies for its paths, but never for these names:
`matchSelfProtectHardFloor` skips that approval whenever a target or the call's input names them.
Also outside the model: an agent that runs `thumbgate gate-check`, `thumbgate cursor-gate` or a hook script itself with a hand-made Claude Code
payload in its own environment, reads the code that run prints, and feeds it to the prompt-hook CLI. These are
deliberate attacks on ThumbGate, not the mistakes the gate exists to stop.

Where a person is. A code is useful only if a person, and not the model, reads the person-only channel. So codes are
issued only on an allow-list of two cases, and every other case gets the plain deny it gets today, with no code and
no hint:
- Claude Code run by a person: `CLAUDECODE=1` in the hook's environment; `CLAUDE_CODE_ENTRYPOINT` not `sdk-*` (the
  Agent SDK and `claude -p`); `CLAUDE_CODE_REMOTE` unset (claude.ai/code, not yet checked); no environment variable
  starting `CODEX_` or `GEMINI_` (hosts that copy Claude Code's hook payload and inherit `CLAUDECODE=1` when started
  from a Claude Code terminal); no `thumbgate_host`; `hook_event_name` absent or `PreToolUse`; and a payload with
  Claude Code's fields `permission_mode`, `transcript_path` and `tool_use_id`. The plugin hook forwards those fields
  to the hard floor. This is a best-effort signal, checked on real installs during rollout. An app using the Agent
  SDK's in-process hooks that was itself started from a Claude Code terminal inherits `CLAUDECODE=1` and a non-`sdk`
  entrypoint, so it can get a code in its own stream; that is the "orchestrator reading stream output" case outside the
  model. The plugin hook now also forwards `cwd`, as `gate-check` already did, so feedback-dir and path resolution in the
  other floors use the folder Claude Code reports.
- Cursor's `beforeShellExecution` adapter (`cursor-gate`), marked in-process with a JavaScript Symbol that stdin JSON
  cannot carry, and with `CURSOR_AGENT` and `CURSOR_BACKGROUND_AGENT` unset (meant to exclude cloud and background
  agents; whether desktop hook processes set either is checked during rollout, and if they do, Cursor gets no codes,
  which fails closed). Cursor shows that hook's `user_message` to the person. Its `preToolUse` hook does not (Cursor
  forum report "preToolUse hides user_message", Cursor 3.23), so `preToolUse` never carries a code (see Channels).
Excluded therefore: every other host (Codex, Hermes, Forge and the rest, which set no `thumbgate_host` and have no
Claude Code payload), a host nested inside a Claude Code session that inherits `CLAUDECODE=1` but sends its own
payload, the skill-load shell check, Cursor MCP calls, and any run with `CI` set. An orchestrator that drives an
interactive Claude Code session and reads its stream output could still see a code; that is outside the model.

Non-goals: no standing allow list; no approval the agent can produce through ThumbGate's own paths; no approval for a known-format token,
a Sonar finding, or content read from a file, a path or staged changes. Honest limit: the design cannot tell a real
secret from a look-alike inside a generic assignment; the person decides, and the person sees a masked summary of the
call before deciding.

## Proposed design

Part A, scanner precision (`scripts/secret-scanner.js`). `shouldSkipGenericAssignment` gains the 200 characters before
the match. When they end inside an AWS ARN token (`arn:aws(-cn|-us-gov)?:<service>:<region>:<account>:…`), the generic
heuristic skips the match. Every known-format pattern still runs on the same text, so a real key next to an ARN is
still caught. The skip applies only when the 200 characters before the match end inside an ARN whose resource part
holds only ARN characters (`A-Za-z0-9/_.:+@-`, so no `=`, `&`, `;` or `?`) and the match itself is `name:value`
with `:` as separator. So `arn:…:token=<value>` and `?r=arn:aws:s3:::b&password=<value>` are still flagged. Under the
optional Sonar provider, a Sonar finding stands as is (and is not approvable); when Sonar finds nothing or fails, the
scanner falls back to the heuristic, and Part A and Part B apply as usual. This fixes the reported ARN case without any approval. The skip lives in `heuristicScanText`, so it applies
everywhere that heuristic runs: hook text, file scans, outbound-file scans, the prompt guard (`prompt-guard.js`) and
the memory firewall (`memory-firewall.js`); that is intended, since an ARN is not a secret in any of them. Staged-commit
scans (`staged-secret-gate.js`) never run the generic heuristic, so Part A does not touch them.

Part B, approve-once (`scripts/secret-approve-once.js`). State lives in `<STATE_DIR>/secret-approvals.json`, where
STATE_DIR is `THUMBGATE_STATE_DIR`, else `$XDG_STATE_HOME/thumbgate`, else `os.tmpdir()/thumbgate` under
`CODEX_SANDBOX` (set inside the Codex sandbox), else `$HOME/.thumbgate` (`os.tmpdir()/.thumbgate` when HOME is unset) (the same order `gates-engine.js` uses).

Flow:
1. Deny. `evaluateSecretGuard` denies as today. The order is: the call is approvable (below), then the call came
   on an allow-listed channel ("Where a person is"), then `notePending` creates a random code
   `S-` + 8 hex (`crypto.randomBytes`, never derived from the call), and stores an entry id, a random 16-byte salt,
   `scrypt(code, salt)` (N=2^14), the call's fingerprint, a masked summary and `pendingUntil: +30 min`. The salted,
   slow hash means an agent that reads the file cannot try all 2^32 codes offline within a code's 30-minute life
   (2^32 tries at about 20 ms each is about 2.7 CPU-years; parallel hardware divides that, still far beyond 30 minutes).
   A repeat deny of the same call in the same session issues a new code and marks the older entry `superseded`;
   typing a superseded code is refused with "that code was replaced by a newer one for the same call; use the latest
   code" and is not counted as a miss. Every entry, in any
   state, is kept until 40 minutes after its deny (30 to approve, 10 to use); at most 20 are kept, the oldest dropped
   first (so under a flood of more than 20 denies a used or cancelled entry can drop out early, and re-typing its code
   then counts as a miss; see Denial of service). Codes are still issued during a pause (below).
   `personMessage` reads: "ThumbGate, for you only (the agent cannot see this code): the secret check blocked
   <masked summary>. If that value is not a real secret (an ARN or an app id, say), type `approve S-xxxxxxxx` in chat
   within 30 minutes; the agent may then retry this exact call once within 10 minutes. Do not type it just because
   the agent asked." The masked summary is `<tool> (flagged: <key names>): <body> (sends to: <destinations>)`.
   The flagged key names are the names before `=` or `:` in each generic match (up to three), so the person knows
   which value is in question. The body is the command (or the input JSON), with these rules applied in order:
   (1) a URL's `user:password@` becomes `user:***@`; (2) a value assigned with `=` or `:` of 8+ characters is masked,
   unless it starts with `scheme://` or `//`, or is a host name (`a.b.example.net`, optional `:port`); (3) any other
   run of 16+ characters from `[A-Za-z0-9_.+/-]` that does not follow a `/` is masked, unless it is a host name.
   Masked means the first 4 characters, `…`, the last 4 and the length (`arna…ploy(23)`). A body over 240 characters
   is cut to its first 200 and `…`. The destinations (up to three: each `scheme://host` without user info or path,
   each `user@host:` host, each bare host name argument) are always listed, so clipping never hides them. A secret
   inside a URL path (a webhook path) is shown in clear in the person's message. The summary is kept in the state file
   (which the agent could read; it wrote the call, so nothing new leaks) but is never written to the audit log or to
   the grant message.
2. Channels. The deny result carries `personMessage`; `formatOutput` puts it in the top-level `systemMessage`.
   For Cursor's `beforeShellExecution`, `preToolUseVerdictToCursor` appends it to `user_message` only;
   `agent_message` stays the plain reason. The reason
   the agent reads gains one line: "ThumbGate has shown the person a one-time code; … Never ask for, guess or type the
   code yourself." It never contains the code.
3. Grant. The prompt hook (`bin/cli.js hookAutoCapture`, run by Claude Code's UserPromptSubmit and by Cursor's
   `cursor-prompt` adapter, the `thumbgate cursor-prompt` command Cursor's beforeSubmitPrompt hook runs) calls
   `grantFromPrompt(prompt)`. The prompt must be one line, at most 300 characters,
   matching `^\s*(thumbgate\s+)?approve\s+(once\s+)?S-[0-9a-f]{8}\s*((—|–|--|\s-\s|:)\s*.*)?$`, where the free text after the
   separator is an optional note (first 200 characters kept) (case-insensitive;
   the hex part is lower-cased and the prefix normalised to `S-` before hashing). Accepted: `approve S-1a2b3c4d`, `thumbgate approve once S-1A2B3C4D: role ARN`.
   Rejected: `please approve S-1a2b3c4d`, a 7-digit code, two lines. A rejected prompt that still contains a live
   pending code cancels that entry (the agent can now see the code) and says so; it is not a miss. A matching pending
   entry becomes granted with `expiresAt: +10 min`. Typing a code that is already granted or used (within its
   40 minutes) says "already approved", and typing a cancelled code (cancelled by a wrong-form prompt or a pause, and
   kept as cancelled for the same 40 minutes) says "cancelled; the next retry shows a new code"; neither is a miss.
   Pause: only prompts that match the format count; a code that
   matches no entry is a miss. Misses are counted per state dir (all sessions on the machine) in a sliding 30-minute window. At the fifth
   miss every pending code is cancelled, and grants are refused ("paused") until fewer than five misses remain in the
   window; a refused grant during the pause is not counted as a further miss. So guessing the 32-bit code through the
   CLI is useless.
4. Use. Before the deny, `consumeApproval` checks the call came on an allow-listed channel (so a hook that cannot
   show a code, such as Cursor's `preToolUse`, never uses a grant up), re-runs `approvable` on the fresh scan, finds a
   granted, unused, unexpired
   entry with the same fingerprint from the same session (no code is issued to a call without a session id, and a
   grant is used only by a call carrying the id it was noted with), claims it with an exclusive create of
   `<STATE_DIR>/secret-approvals.used/<entry id>.used` (`open(…, 'wx')`; the entry id is random per code, so a later
   approval of the same call never collides; the loser of a race gets EEXIST and is denied; the marker is the record of
   use, and its folder is protected like the state file),
   marks `usedAt` and `usedBy` (the call's `tool_use_id`), and the guard returns `warn` instead of the deny: the call
   runs. This happens in `evaluateSecretApproveOnce`, which `evaluateSecretGuard` calls after the advisory check and
   before it would deny. Through `gate-check` the agent reads "Allowed once: the person approved this exact call";
   through the plugin hook the hard floor simply does not deny, and the later gates run as usual. A second identical
   call is denied, except the same tool call seen by the second installed hook (Channels).
5. Off switch: `THUMBGATE_SECRET_APPROVE_ONCE=0`. Tenant scope: no codes and no uses (a grant typed there is never used).

Approvable means all of: the off switch is not set; every finding is `generic_assignment`, not advisory, and read from
the call's own text (an explicit source `command`, `tool_input` or `text`; a finding with no source is not inline; never `command_file`, `outbound_file`, `path`,
`staged-commit` or another file source); and no other `SECRET_PATTERNS` entry (every pattern except
`generic_assignment`) matches anywhere in the JSON of the tool input, whatever provider produced the findings; and
the command does not run `git commit` or `git push` (`\bgit\b[^\n|;&]*\b(commit|push)\b`), because those send
staged or committed content that this text scan never reads. Sonar findings always carry the id `sonar_secret_detection`, never
`generic_assignment`, so they are never approvable.

"Exact call" means every executing field: the fingerprint is SHA-256 over the tool name, the working directory the
hook reports (`cwd`), and the tool input JSON with keys sorted at every depth, leaving out `description` and `timeout` for Bash only (Claude Code's Bash fields that describe the call,
which agents rewrite on every retry; in other tools, such as an MCP issue tool, `description` can be sent content, so it
counts), taken from the same `input` object at note and at consume time. Only inline findings are approvable,
so file content and staged content cannot change under a grant.

Locking: `notePending`, `grantFromPrompt` and `consumeApproval` each hold an exclusive-create lock file
(`secret-approvals.json.lock`, stale after 5 seconds) around their read-modify-write, so a miss cannot roll back a
newer use or the miss count. The slow scrypt checks run before taking the lock. The lock file is protected like the
state file. A lock older than 5 seconds is broken; two writers could then overlap once, which can lose a
pending code or a miss count, or overwrite a newer `cancelledAt` (bringing back a code the agent may have seen as
pending); it never creates a grant, and a used grant stays used because the used-marker blocks reuse.

Channels per host. `gate-check` returns `systemMessage` itself. The plugin hook forwards the hard floor's
`systemMessage` in its own block response. If both are installed (Claude Code runs them in parallel), each issues its
own code for the same call; the person may see two, and one of them supersedes the other. If one is refused as
"replaced", type the other. On the approved retry both hooks see the same `tool_use_id`: the first uses the grant
and records the id as `usedBy` in the state file; the second, with the same fingerprint and the same id, passes once
too (recorded as `twinUsedAt`, audited), at any time before the grant's 10 minutes end, since the id names one call.
A third evaluation, or a new call with a new id, is denied. Cursor: only `beforeShellExecution` (`cursor-gate`)
issues and uses codes. Cursor gives no per-call id (`generation_id` names a whole agent turn), so Cursor gets no twin
pass: the approved call runs once, a repeat in the same turn is denied, and when `cursor-gate` is wired more than once
(project and user `hooks.json`, or the marketplace plugin) the second copy denies the approved call (fail closed; the
person removes the duplicate wiring). Cursor's default local install also gates shell calls on
`preToolUse` (`cursor-pretool`), which runs first and keeps the plain deny with no code, so in that install the
person never sees a code and approve-once does not apply; it applies where `beforeShellExecution` is the shell gate.
Part A still fixes the reported ARN case everywhere. Making codes reach the person in the default Cursor install
needs either Cursor to show `preToolUse`'s `user_message` or another person-only channel; that is future work, not
this change.

Repeat-after-deny: a gate the person can turn on from their own thumbs-down ("retried a denied action without my
yes"); once on, it records every deny and refuses a retry before the person's next turn. A secret deny that issued
the person a code is not recorded, so the approved retry is not refused by it.

Recent commands: ThumbGate keeps the last few allowed shell commands (`recent-commands.jsonl`) so a thumbs-down can
name the command it is about. An approved-once call is never kept there, since it carries the flagged value. The
skip is keyed on the command the grant let through in this process (`APPROVED_ONCE_COMMANDS`, never cleared, so in the warm daemon an approved command's
text is never recorded again, which errs toward privacy), not on the
output text, which another gate's long warning could clip.

State folder: both hooks resolve STATE_DIR from the environment the host gives them. If they differ, a grant lands
where consume never reads it, and the call simply stays denied (fail closed).

Fail closed: the module is required lazily inside `evaluateSecretGuard`; `notePending` and `consumeApproval` are each
wrapped in try/catch in the gate, and catch means "no approval", so a broken module or file keeps the deny. The
Cursor adapter sets its channel mark with `Symbol.for('thumbgate.cursorShellPersonChannel')` directly and does not
load the module, so a broken module cannot affect other Cursor shell calls. A grant re-checks, under the lock, that
its entry is still pending (not cancelled, replaced or past its 30 minutes), and a use skips cancelled entries.

Protection of the state file: `gates-engine.js` (`LEARNED_RULE_STORE_FILE`, the Write/Edit target pattern and the
shell command pattern) matches `secret-approvals.json`, `secret-approvals.json.lock` and `secret-approvals.used/` by
name in any folder, so agent Write/Edit and shell writes (`echo > …`, `rm`, `mv`) of them are denied by the hard
floor like `gate-state.json`. `scripts/self-protection.js` matches the same names for its classification API.

Audit, two records in `audit-trail.jsonl`. (1) Override records (`scripts/override-audit.js`, `source: cli`, the
existing enum value for ThumbGate's own process, `gateId: secret-exfiltration`): grant (`approve-once <entry id>:
<tool> call <first 12 hex of the fingerprint> (finding ids)`), every miss (`approve-once miss n/5`, never the typed
code), every issued code (`approve-once <entry id> issued: <tool> call <first 12 hex>`, never the code), every use
and twin pass. The actor says who acted: `person-prompt` for a grant, `prompt-hook` for a miss (the
agent can cause one), `secret-guard` for an issued code and a use. These hold ids, plus the grant's optional note, which is the
person's own words and is checked by the prompt guard before the grant runs. (2) The gate's own decision record
(`recordAuditEvent`, `source: secret-approve-once`, `decision: warn`) for a use, written with an empty tool input. A
secret deny keeps its existing gate record, which, like every secret deny today, holds the tool input after
`redactSecrets`, clipped to 200 characters.

## Alternatives considered

- Scanner precision only (Part A without Part B): adopted as Part A, but it cannot cover every look-alike (a client id
  under a `token=` name looks exactly like a token), so Part B stays for the rest.
- Let `npx thumbgate unblock secret-exfiltration` work: rejected, an agent can run the CLI.
- A code derived from the call fingerprint, shown in the deny reason (draft 1): rejected after review; the agent could
  run `CLAUDE_USER_PROMPT='approve S-…' npx thumbgate hook-auto-capture` itself.
- Allow by value (approve the ARN string everywhere): rejected, a standing allow list can later let a real key through.
- Downgrade all generic findings to warn: rejected, it removes the block for every look-alike without the person's yes.
- A longer code (10+ base32 characters) instead of a slow hash: rejected, the person types it by hand; scrypt with a
  per-entry salt makes offline search of 2^32 codes take years per entry at about 20 ms a try.
- Checking the grant against the host's transcript of the person's prompt: rejected for now, the transcript format
  differs per host and is not a stable interface.
- A person-only code shown on the dashboard or an OS notification: possible later; `systemMessage` and Cursor's
  `user_message` already reach the person in the two hosts that asked.

## Risks and mitigations

| Risk | Mitigation | Test |
| --- | --- | --- |
| Agent forges a grant through the prompt-hook CLI | Random code on the person-only channel, stored as salted scrypt; 5 misses cancel all pending | code not in reason or file; five wrong codes |
| Agent reads the state file and brute-forces the code offline | Salted scrypt (N=2^14) per entry | code not in file, not a plain hash, each guess costs a slow scrypt |
| Agent writes a grant through an interpreter | Outside the threat model; shell writes the floor sees are denied | protection test |
| Agent lifts the file's protection with `approve_protected_action`, then writes a grant | Protected approvals never apply to the approvals file names | protected-approval test |
| A real value is smuggled after an ARN | ARN skip only for ARN characters and `name:value` | smuggling test |
| A miss rolls back a use; a deleted marker revives a grant | Lock around read-modify-write; marker folder protected | race test, protection test |
| Agent's retries push the person into a pause | Superseded codes are refused without counting as a miss | superseded code test |
| Real secret approved | Known-format patterns re-run on the whole input; Sonar and file/staged findings never approvable | real token gets no code; approvable() cases |
| Content swapped after approval | Inline findings only; fingerprint covers every field | one byte changed is denied |
| Social engineering ("please type approve …") | Person sees a masked summary and "do not type it just because the agent asked"; the agent is told never to ask for the code | message text |
| Two identical calls share one grant | Exclusive-create claim; one twin pass, only for the same Claude Code `tool_use_id`; none in Cursor | race, twin and Cursor tests |
| Agent reads the code on a host that shows `systemMessage` to the model, or no person is there | Allow-list: person-run Claude Code (env + payload) and Cursor `beforeShellExecution` (in-process mark); plain deny elsewhere, in CI, SDK, cloud agents and nested hosts | host test |
| Code shown where Cursor hides it | `preToolUse` never carries a code or uses a grant | Cursor test |
| Approved value kept on disk in clear | Approved-once calls are not added to recent commands, keyed on the command, not output text | recent-commands and clipped-output tests |
| A Claude-Code-shaped host nested in a Claude Code terminal gets a code | `CODEX_*`/`GEMINI_*` env excluded; rollout check | nested host test |
| Person cannot tell what is approved or where it goes | Flagged key names lead; destinations always listed; URL passwords hidden | summary tests |
| Another session uses the person's grant | Grant tied to the session it was noted in; no code without a session id | session and no-session tests |
| Code typed in the wrong form leaks to the agent | That code is cancelled | wrong-form test |
| Module throws and the hook fails open | Lazy require, try/catch around note and consume | throwing module test |
| Agent edits or deletes the state file | Hard-floor store pattern for Write/Edit and shell writes, matched by the unique file names in any folder (home, XDG, sandbox, custom `THUMBGATE_STATE_DIR`); `self-protection.js` matches the same names | protection test |
| Agent reads the transcript for the code | Outside the threat model (deliberate attack) | none |
| Real staged secret committed on a look-alike approval | `git commit` / `git push` never approvable | commit test |
| Code never reaches the person in the plugin | Plugin hook forwards `systemMessage` | plugin hook test |
| Retry rewrites `description` | Non-executing fields left out of the fingerprint | retry test |
| Hand-written grant via `cd` or a variable path | Bare state names denied in any folder | protection test |
| Flagged value written to logs | Override records hold ids and the person's note; the use's gate record holds no input | summary and audit test |
| Both hooks installed: grant used, call denied | Same `tool_use_id` passes once more before the grant ends, audited | twin hook test |
| Repeat-after-deny refuses the approved retry | Approve-once denies are not recorded | repeat-after-deny suite |

Accepted: a grant is used when the secret guard passes it, even if a later floor (catastrophic, canary) then denies
the call; the person can approve again. If that later floor's deny is recorded by the person's own
repeat-after-deny rule, that rule then refuses further retries of the call; this is the person's own rule working. Approve-once works in every enforcement mode, including live/strict, because
it is the person's own decision ("live" or "strict" mode is `THUMBGATE_GOVERNANCE_MODE=live` or
`THUMBGATE_STRICT_ENFORCEMENT`, where more gates deny instead of warn). Denial of service only (never a grant): an agent can flood denies to push the person's
pending entry out of the 20 slots, make five bogus prompt-hook calls to pause grants for up to 30 minutes, or hold the
lock file, or flood more than 20 denies so a used or cancelled entry drops out early. The person
can wait or approve again later. If saving a grant fails (lock busy, disk error), the code the person typed stays
pending although the agent has now seen it in the chat; it still needs this exact call within the code's 30 minutes,
and the person can wait for it to expire instead of retrying. A code the person types during a pause is cancelled, so the
agent, which then sees it in the chat, cannot use it once the pause ends; the person gets a new code on the next
retry. Known limit of Part A: anything inside the ARN's resource part, including `/` and further `:` segments
(`arn:aws:s3:::bucket/password:<value>`), is skipped by the generic heuristic; known-format patterns still run, and a mistaken agent does not write this. In Claude Code the prompt hook's stdout reaches the agent, so it learns "the person approved one blocked
call" (never the code, which by then is used up as a grant anyway); the Cursor prompt hook does not echo the grant,
so the person tells Cursor's agent to retry. The Cursor prompt hook (`cursor-prompt`) shows the person none of the
prompt hook's answers ("replaced", "paused", "cancelled", "already approved", no match), so in Cursor the person
learns the result only from whether the retry runs. Before the approve-once parser, `person-approval.js` reads the
same prompt; its pattern needs a path (`/`, `.` or `*`), so it never takes `approve S-…`.

## Files

- `scripts/secret-scanner.js` (Part A: ARN skip in `shouldSkipGenericAssignment`)
- `scripts/secret-approve-once.js` (new)
- `scripts/gates-engine.js` (`evaluateSecretGuard` note/consume; new `evaluateSecretApproveOnce`, which audits a use
  with source `secret-approve-once`; `formatOutput` systemMessage; store patterns; `rememberDeniedCall` skips a deny
  that issued a code; `rememberAllowedShellCommand` skips an approved-once call by command; `matchSelfProtectHardFloor` never lets a
  protected-action approval open the approvals file names)
- `scripts/cursor-shell-gate.js` (`systemMessage` to `user_message` only; `beforeShellExecution` marks its input
  with the Cursor channel Symbol)
- `scripts/hook-pre-tool-use.js` (forward the hard floor's `systemMessage` in its block response; pass `tool_use_id`,
  `session_id`, `permission_mode`, `transcript_path` and `cwd` to `runHardFloor`, plus `thumbgate_plugin_hook: true`
  so the self-protect check never answers "ask" to a hook that forwards only refusals)
- `scripts/self-protection.js` (the same unique state names as the hard floor)
- `bin/cli.js` (`hookAutoCapture` calls `grantFromPrompt`)
- `tests/secret-approve-once.test.js` (new); package ratchets in `tests/package-boundary.test.js` (file count and
  unpacked size), `tests/public-bundle-ratchet.test.js` (`BASELINE_FILE_COUNT`) and `tests/public-core-boundary.test.js`
  (`CEILING`)
- `.changeset/secret-approve-once.md` (new), `package.json` (add `scripts/secret-approve-once.js` to `files` so it
  ships in the npm package; register the test in the `test:feedback-reward` script)

## Detailed Implementation Plan

1. Part A in `secret-scanner.js`; `heuristicScanText` passes the 200 characters before each match.
2. `scripts/secret-approve-once.js`: `statePath`, `personChannel`, `fingerprintCall`, `hashCode`, `approvable`, `hasKnownFormatSecret`,
   `summarize`, `notePending`, `agentHint`, `parseApproveOnce`, `grantFromPrompt`, `consumeApproval`. Writes are tmp +
   rename with mode 0600.
3. `gates-engine.js`: consume (`evaluateSecretApproveOnce`) after `evaluateSecretAdvisory`, note after the deny
   audit (both with the same tool name, `'unknown'` when missing), `personMessage` → `systemMessage` in
   `formatOutput`, store-file patterns, the `rememberDeniedCall` skip.
4. Cursor mapping, prompt-hook call, self-protection path, payload forwarding in the plugin hook,
   `package.json` `files` entry and the three package ratchets named under Files.
5. Tests: deny without code in the reason and with it in `systemMessage`; hash-only storage; grant, single use,
   one-byte change, expiry; five misses; race; real token, Sonar, file and staged findings not approvable; prompt
   format; superseded code is not a miss; the code never appears in the audit log; Write/Edit/shell writes to home and XDG state paths denied; Cursor `user_message` vs `agent_message`;
   throwing module keeps the deny; off switch; ARN skipped while a real key beside it is caught; `git commit` / `git
   push` not approvable; a rewritten `description` is the same call; the plugin hook shows the code to the person only;
   codes only on person-run hosts; twin pass only for the same Claude Code `tool_use_id`; session scope; destinations named;
   `=URL` and JSON URLs in clear; repeat-after-deny does not record a coded deny but still records a real-secret deny;
   during a pause a refused grant is not a miss and the typed code is cancelled; a re-typed code is not a miss, also
   after later writes; a code typed in the wrong form is cancelled; flagged key names, bare-host destinations and
   hidden URL passwords in the summary; a forged `thumbgate_host`, a non-Claude-Code payload or a `CODEX_*` env gets
   no code; Cursor `preToolUse` keeps the plain deny and never uses a grant, `beforeShellExecution` shows the code,
   runs the approved call once, and a repeat in the same turn is denied; a cancelled code says so and is not a miss;
   an approved call is not kept in recent commands, even when its output text was clipped; a protected-action
   approval does not open the approvals file; a call without a session id gets no code.

## Rollout

Default-on. Part A only removes ARN false positives of one heuristic; Part B only adds a path that needs the person's
typed code. Measure: override-log records with `gateId: secret-exfiltration` by actor: `person-prompt` (grants), `prompt-hook` (misses)
and `secret-guard` (codes issued, uses and twin passes), and the secret gate's block count. Issued codes against
grants per host shows whether codes reach people; wrong-form and pause cancellations are not audited. Before announcing it, run one
look-alike deny and approval on a real install of each host and confirm both directions: the person sees the code,
and the agent cannot repeat it. Claude Code: the `systemMessage` line, interactive and with `claude -p` (no code).
Cursor: the `beforeShellExecution` `user_message`, in agent mode and in ask mode.

Known limits: a note typed after the code that itself looks like a secret is stopped by the prompt guard before the
grant runs, so nothing is approved; the person types the code again without that note. The "sends to" list shows
host names only (no user info, no path). A grant check runs scrypt against the live entries, then the granted
and the cancelled ones, and a wrong-form prompt checks up to 3 codes against 20 entries: worst case about 60 scrypt
runs at 20-50 ms, so 1.2-3 seconds in the prompt hook, within Cursor's 10-second limit.

<!-- design-review
verdict: GO
doc_sha256: 6b72ca6179f165750d23fcf329ab7f04aff93d52e0b98b98ca7f3858d3b9e758
author_run: session_01XTbxEach21ZttuHd5bSd3Z
stamped_at: 2026-12-02T21:09:01Z
egm_commit: d306fb1fe813115d2ee5da11abb3fc949f4962ee
review comprehension: docs/designs/reviews/2026-12-02-secret-approve-once/comprehension.md
report_sha256 comprehension: f08da3d1a8216ea9d32ead25f6299385913a4df1fb853e9f5b246126d2c4015b
review adversarial: docs/designs/reviews/2026-12-02-secret-approve-once/adversarial.md
report_sha256 adversarial: 8358631c7a126cb709607e489aef67d1f826be58ac4f8ba80b214565c196d0d0
review readiness: docs/designs/reviews/2026-12-02-secret-approve-once/readiness.md
report_sha256 readiness: c08e61ba87488e7694b917b1e78a9cefed58c4aaa82230509eda4a740e9d9bd7
-->
