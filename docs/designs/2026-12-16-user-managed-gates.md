# User-managed gates: create, edit, delete and disable your own rules

## Goals and non-goals

Goals: a person can write a rule before anything goes wrong, change it later, switch it off, and delete it, from the person-only dashboard page and from the CLI. A saved change applies on the next agent command.

Non-goals: no change to built-in gates, hard blocks, pricing or the free-tier cap; no agent-side rule authoring; no sharing of custom rules (team push stays as is); no natural-language rule drafting.

## Background (how it works today, version 1.101.3)

ThumbGate is a local pre-action firewall for AI coding agents. A hook runs before every agent tool call and `loadGatesConfig` (in `scripts/gates-engine.js`) rebuilds the gate list on each call: built-in gates (`config/gates/default.json`), then learned gates (`auto-promoted-gates.json` in the project's feedback directory, created from a person's thumbs-down), then lesson checks. Gates are checked in list order and the first matching gate decides. A gate either warns (the call runs, a warning is added and the fire is counted in `gate-stats`) or blocks (the call is refused). Since 1 and 4 December 2026 only a short default list blocks (catastrophic commands, secrets, the self-protect rules); every other gate warns unless the person opts it in. `earnedHardBlock` is the engine's check for "this non-default gate may block". A gate with `source: 'manual'` is never retuned by `self-improve` or `session-review`.

The feedback directory is the per-project store folder resolved by `resolveFeedbackDir`; rules in it carry a `projectKey`, and `gateAppliesToProject` only applies a project-scoped gate in the project whose key matches. The person-only page is `/override` on the local dashboard server: the CLI `thumbgate dashboard --open` hands the browser a one-time token that is exchanged for an HttpOnly session cookie; every action also needs a loopback request, a same-origin check and the typed word APPROVE. An agent that can only run shell commands has no such cookie. `thumbgate unblock <id>` is the person-only CLI that turns one non-catastrophic block into a warning for up to 24 hours.

## Problem

ThumbGate only learns from thumbs. A person cannot say "never run `terraform apply` here" without first watching an agent do it and thumbing it down. Rules can only be disabled or removed on `/override`, or hand-written into `~/.config/thumbgate/extra-gates.json`, which is global (it applies in every project), not shown anywhere, and not editable from the product. The main dashboard says "There is no dashboard disable switch." The Gate Rule Builder is a Claude artifact outside the npm package.

## Plan

One store, one library, three surfaces.

1. **Store.** `<feedbackDir>/custom-gates.json`: `{ "version": 1, "rules": [ { id, name, pattern, toolNames, action, message, disabled, projectKey, global, createdAt, updatedAt } ] }`. `action` is `warn` (default) or `block`. `projectKey` is captured at create time with `projectForCapture` (the project whose store it is). `global: true` (CLI `--global`, a checkbox on the page) makes the rule apply in every project; the default is this project only. `id` is generated as `user-<slug>` and never accepted from input on create. Every change is written to the audit trail.
2. **Library `scripts/user-rules.js`.** `list`, `get`, `create`, `update`, `remove`, `setDisabled`, `validate`, `preview`. Validation, all before a rule is saved: the pattern is at most 300 characters and compiles as a regex; it has at least 3 literal characters; it must not match the empty string or any of a fixed list of benign commands (`ls`, `git status`, `echo hi`, `npm test`, `pwd`), which rejects `.*`, `^`, `x|`, `(?:)`, `[\s\S]*` and the like by behaviour rather than by name; it must not contain a nested quantifier such as `(a+)+` or `(.*)*`; and it must finish against an adversarial 5,000-character string inside `vm` with a 50 ms timeout, so a pattern the heuristic misses is still refused. `toolNames` is a subset of `Bash`, `Write`, `Edit`, `MultiEdit`, `WebFetch`, `mcp__*` (default `Bash`); `message` is at most 300 characters; at most 100 rules. `preview` is advisory: it reuses `rule-preview.previewRule` (replay over the audit trail) and returns hits, how many the person had allowed, and an `inconclusive` count. It uses the same case-insensitive flag as the engine (see item 3) but not the engine's command canonicalisation, so the page says "approximate"; a block rule with inconclusive rows is shown a warning, never a "safe" mark. Preview runs the same `vm` timeout guard.
3. **Engine load.** After the lesson-check block in `loadGatesConfig` (so user rules never use up the free-tier room that block computes), `if (!configPath && !tenantDataScope())` read the store with `gatesFromRules`. Disabled rules are dropped. A rule whose `id` equals any existing gate id is dropped with one stderr warning. Each rule becomes `{ id, layer:'Execution', pattern: '(?i)' + pattern, toolNames, action: 'warn'|'block', severity:'high', message, source:'manual', userRule:true, scope: global ? 'global' : 'project', projectKey }`, so `gateAppliesToProject` applies it in its own project (or everywhere when global) and nowhere else; a rule with no valid key is dropped, never made global by accident. A `block` rule goes at the front of the gate list (like a `hardDeny` extra gate), so a built-in warn gate cannot shadow it; a user block can only add a refusal, never remove one, because every built-in hard block still denies the same call on its own. A `warn` rule goes at the end. A `block` rule's key joins `USER_BLOCK_GATE_KEYS` (a set keyed by `hardDenyKey`), which `earnedHardBlock` consults; the set is cleared at the top of every load, including loads with an explicit `configPath` that skip user rules. A corrupt or unreadable store never silently disables rules: the load writes one stderr line naming the file, and `thumbgate rules list` and the page show the error.
4. **Person-only enforcement.** (a) The person's own `custom-gates.json`, `custom-gates-removed.json`, and the lock and temp files beside them are added to `LEARNED_RULE_STORE_FILE` in `scripts/gates-engine.js` (Write and Edit path check, and the shell-write check) as `custom-gates(?:-removed)?\.json(?:\.lock|\.\d+\.tmp)?`, and to the self-protect pattern in `config/gates/default.json`, so an agent's Write, Edit or shell redirect into them is refused like an edit of `auto-promoted-gates.json`. (b) `scripts/security-baseline.js` gains a deny, next to `tg-sec-agent-self-unblock`, for an agent running `thumbgate rules add|edit|delete|disable|enable`; a person who scripts it sets `THUMBGATE_RULES_AS_PERSON=1` in their own shell, like `THUMBGATE_UNBLOCK_AS_PERSON`. (c) The CLI mutations also refuse when `shellCallerLooksLikeAgent` is true (no TTY, or an agent marker in the environment). (a) and (b) stop the agent in the hook; (c) is friction and an audit signal, not authentication: a pseudo-terminal defeats it, as `person-approval.js` already says, and the hook deny is what covers that case. Known limit shared with `auto-promoted-gates.json`: a command that builds the path at run time (`node -e`) is not matched. `list`, `show` and `preview` are read-only and open to agents. Exit codes: 0 done, 1 error, 2 refused as agent.
5. **CLI.** `thumbgate rules list|show|add|edit|delete|disable|enable|preview`. Bare `thumbgate rules` keeps writing `prevention-rules.md`. `add --pattern "<regex>" [--name ...] [--message ...] [--action warn|block] [--tool Bash] [--global]` prints the preview first; there is no `--yes`, and a block rule asks for the word `BLOCK` in the terminal.
6. **Dashboard.** `src/api/server.js` adds `custom` to `/override/state` and the actions `create-custom`, `update-custom`, `delete-custom`, `disable-custom`, `enable-custom`, `preview-custom` to `/override/action`, behind the existing local-only check, session cookie, same-origin check and typed APPROVE (each new action is tested for the missing-APPROVE and missing-session cases). `scripts/admin-override.js` renders a "Your rules" panel: an add form (pattern, action, message, global checkbox, Preview button) and per-rule Edit, Disable or Enable, Delete. `public/dashboard.html` replaces "There is no dashboard disable switch" with a pointer to `thumbgate dashboard --open` and `thumbgate rules`.

## Risks and limits

- A bad warn rule only adds a warning; a bad block rule can refuse the person's own work. Mitigations: block is opt-in and needs a typed `BLOCK` or APPROVE, the preview shows past hits, disable and delete are one click, and `thumbgate unblock <id>` (person-only; `user-` ids are not on the never-unblockable lists, which the tests assert) turns a user block into a warning for up to 24 hours.
- Regex slowness: the engine's `compileGatePattern` only translates a leading `(?i)` and catches syntax errors; it has no backtracking guard. This design therefore adds its own: the nested-quantifier rejection and the timed `vm` run in Plan item 2. At most 100 rules and 300 characters bound the rest. A pattern that backtracks only on a long input the validator did not try remains possible; the limit is stated, not hidden.
- A deleted rule is copied to `custom-gates-removed.json`; restoring is copying the object back into `rules` by hand. Create, update, disable and remove are audit events with `decision: 'rule-change'`, a new decision type that is not counted as an override by `self-improve` or the assurance report (a test asserts the override counters do not move).
- Releases: users see this only after a release ships it; any copy says "from version X" once X exists.

## Accepted trade-offs

- Custom rules are not counted against the free-tier cap of three learned rules. This adds no paywall and no price change; whether to cap them is the owner's pricing decision and is not made here.
- Regex only: no plain-English rule drafting in this slice.
- Preview is approximate (no command canonicalisation, redacted audit rows).

## Alternatives

- Reuse `extra-gates.json`: global, hand-edited, no project scope and no place to see it; rejected, and it stays supported untouched.
- Write user rules into `auto-promoted-gates.json`: rejected, the learned store is pruned, TTL-expired and free-tier capped by design.
- Dashboard only: rejected; the CLI works on machines with no browser, and the request was for both.
- Let agents propose rules into a pending list: attractive, and parked; a pending-checks design was parked after four NO-GO reviews on 1 December 2026 (`docs/designs/proposed-checks/PARKED.md` in the project files) and needs its own review.

## Files

- `scripts/user-rules.js` (new)
- `scripts/gates-engine.js`
- `config/gates/default.json`
- `scripts/security-baseline.js`
- `scripts/admin-override.js`
- `src/api/server.js`
- `bin/cli.js`
- `public/dashboard.html`
- `tests/user-rules.test.js` (new)
- `tests/user-rules-engine.test.js` (new)
- `.changeset/user-managed-gates.md` (new)

## Detailed Implementation Plan

1. `scripts/user-rules.js`: `storePath(feedbackDir)` is `path.join(feedbackDir, 'custom-gates.json')` through `assertScopedDataPath`. `readStore` returns `{version:1, rules:[], error?}`; a missing file is empty, an unparsable file sets `error` and writes one stderr line; a symlink is refused. `writeStore` takes a `mkdir` lock `custom-gates.json.lock` (the approach `admin-override.js` uses, 3 s deadline, stale after 10 s), writes `custom-gates.json.<pid>.tmp`, renames. `create` validates, builds `id = 'user-' + slug(name || pattern)` with a 4-character suffix on collision, captures `projectKey`, stamps times, appends. `update(id, patch)` allows `name`, `pattern`, `toolNames`, `action`, `message`, `global`; `id` and `projectKey` are immutable. `remove` appends to `custom-gates-removed.json`. `setDisabled(id, bool)`. All four mutations record `decision: 'rule-change'` with `source: 'person-rules'` through the audit-trail recorder.
2. `gates-engine.js`: the `loadGatesConfig` addition and `earnedHardBlock` change from Plan item 3; extend `LEARNED_RULE_STORE_FILE`.
3. `config/gates/default.json`: extend the self-protect pattern with the same file list. `security-baseline.js`: the rules-subcommand deny and the `THUMBGATE_RULES_AS_PERSON` opt-in, and the same opt-in added to the `guard-tamper` export list so an agent cannot set it.
4. `bin/cli.js`: a `rulesCmd()` dispatcher in front of the existing `rules()` body (kept for no subcommand); help-list line and `Usage:` entry.
5. Server and page as in Plan item 6; actions reuse `ovr.CONFIRM_WORD` and return `{ ok, message }`.
6. Tests. `user-rules.test.js`: validation (empty, `.*`, `x|`, `(?:)`, `[\s\S]*`, `(a+)+$`, bad regex, 301 characters, fewer than 3 literal characters, the 101st rule); create/update/remove/disable round trips; atomic write and lock; tombstone; corrupt store reports an error; id and projectKey immutability; no id shadowing of `force-push`; agent-shell refusal (exit 2); a rule fires in its own project and not in another, and fires in both when global. `user-rules-engine.test.js`: a warn rule warns on the next `evaluateGates` call with no restart; a block rule denies, and denies a command that also matches a built-in warn gate; editing the pattern changes the next verdict; disable and delete stop it; a user rule cannot lift `force-push`; free-tier lesson-check room is unchanged by user rules; Write and Bash-redirect into `custom-gates.json`, its tombstone and lock are refused; the hook denies an agent's `thumbgate rules delete` and `THUMBGATE_RULES_AS_PERSON=1 thumbgate rules delete`; `/override/action` refuses each new action without a session or without APPROVE; `rule-change` events do not move override counters; 100 rules add under 5 ms to a gate check. After the tests, a real-browser run of the page and a CLI run in a temp project, recorded in the PR.
7. Changeset `.changeset/user-managed-gates.md` (a `minor` bump of the `thumbgate` package, the repo's changeset convention).
