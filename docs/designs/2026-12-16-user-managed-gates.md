# User-managed gates: create, edit, delete and disable your own rules

## Goals and non-goals

Goals: a person can write a rule before anything goes wrong, change it later, switch it off, and delete it, from the person-only dashboard page and from the CLI. A saved change applies on the next agent command.

Non-goals: no change to built-in gates, hard blocks, pricing or the free-tier cap; no agent-side rule authoring; no sharing of custom rules (team push stays as is); no natural-language rule drafting.

## Problem

ThumbGate only learns from thumbs. At 1.101.3 a person cannot say "never run `terraform apply` here" without first watching an agent do it and thumbing it down. Rules can only be disabled or removed (`/override`), or hand-written into `~/.config/thumbgate/extra-gates.json`, which is global, not shown anywhere, and not editable from the product. The main dashboard says "There is no dashboard disable switch." The Gate Rule Builder is a Claude artifact outside the package.

## Plan

One store, one library, three surfaces.

1. **Store.** `<feedbackDir>/custom-gates.json`, shape `{ "version": 1, "rules": [ { id, name, pattern, toolNames, action, message, disabled, createdAt, updatedAt } ] }`. `action` is `warn` (default) or `block`. `id` is generated as `user-<slug>` and is never accepted from input on create, so a rule cannot shadow a built-in id. Writes are atomic (temp file then rename) under a lock file, and every change is written to the audit trail with `source: 'person-rules'`.
2. **Library `scripts/user-rules.js`.** `list`, `get`, `create`, `update`, `remove`, `setDisabled`, `validate`, `preview`. Validation: pattern compiles as a case-insensitive regex, at most 300 characters (the `rule-preview` limit), no empty or match-everything pattern (`.*`, `^`, `.`), `toolNames` from a known set (default `Bash`), `message` at most 300 characters, at most 100 rules. `preview` calls `rule-preview.previewRule` and returns how many past calls it would have hit and how many the person had allowed, so a person sees a noisy rule before saving it.
3. **Engine load.** `loadGatesConfig` in `scripts/gates-engine.js` reads the store (skipped under a tenant data scope or an explicit `configPath`, like the learned gates), drops disabled rules, and maps each to a gate with `source: 'manual'`, `layer: 'Execution'`, `scope: 'project'`. `source: 'manual'` already tells `self-improve` and `session-review` never to retune a hand-made rule. A `block` rule is added to a new `USER_BLOCK_GATE_KEYS` set (keyed by `hardDenyKey`) that `earnedHardBlock` consults, so it refuses the call; a `warn` rule goes through the normal warn path and counts fires in `gate-stats`. The load runs on every hook call (it already re-reads the learned store each call), so the next command sees the change. User gates are pushed after the primary and learned gates, so a built-in hard block still matches first and a user rule can never lift or reorder one.
4. **Person-only enforcement.** `LEARNED_RULE_STORE_FILE` in `scripts/gates-engine.js` and the self-protect pattern in `config/gates/default.json` gain `custom-gates\.json`, so an agent's Write, Edit or shell redirect into the store is refused like an edit of `auto-promoted-gates.json`. The CLI mutations (`add`, `edit`, `delete`, `disable`, `enable`) refuse when `shellCallerLooksLikeAgent` is true (no TTY or an agent env marker) and print the exact command to run in the person's own terminal. `list`, `show` and `preview` are read-only and open to agents.
5. **CLI.** `thumbgate rules list|show|add|edit|delete|disable|enable|preview`. Bare `thumbgate rules` keeps writing `prevention-rules.md`. `add --pattern "<regex>" [--name ...] [--message ...] [--action warn|block] [--tool Bash]` previews first and prints the numbers; there is no `--yes`, and a block rule asks for the word `BLOCK` in the terminal.
6. **Dashboard.** `src/api/server.js` adds `custom` to `/override/state` and actions `create-custom`, `update-custom`, `delete-custom`, `disable-custom`, `enable-custom`, `preview-custom` to `/override/action`, behind the existing local-only check, session cookie, same-origin check and typed APPROVE. `scripts/admin-override.js` renders a "Your rules" panel with an add form (pattern, action, message, Preview button) and per-rule Edit, Disable or Enable, Delete. `public/dashboard.html` replaces "There is no dashboard disable switch" with a pointer to `thumbgate dashboard --open` and `thumbgate rules`.

## Risks and limits

- A bad warn rule only adds a warning; a bad block rule can refuse the person's own work. Mitigations: block is opt-in, the preview shows past hits, disable and delete are one click, and `thumbgate unblock <id>` still turns a user block into a warning for up to 24 hours.
- A pattern that is pathological for the regex engine (nested quantifiers) could slow every hook call. The engine already compiles gate patterns through one guarded path (`gates-engine-pattern-compile.test.js`); user patterns go through that same path, and the length limit applies.
- A deleted rule is copied to a tombstone list (as `remove-learned` does) so an accidental delete can be restored by hand; disable and remove are in the audit trail.
- Releases: users see this only after the GitHub tarball channel or npm ships it; copy must say "from version X".

## Alternatives

- Reuse `extra-gates.json`: global, hand-edited, and it already carries `hardDeny` semantics; rejected because it has no project scope and the person has no place to see it. It stays supported untouched.
- Write user rules into `auto-promoted-gates.json`: rejected, the learned store is pruned, TTL-expired and free-tier capped by design.
- Dashboard only: rejected, Igor asked for CLI as well and the CLI works on machines with no browser.
- Let agents propose rules into a pending list: attractive, and parked; it needs its own review (a pending-checks design was parked after four NO-GOs on 1 Dec).

## Files

- `scripts/user-rules.js` (new)
- `scripts/gates-engine.js`
- `config/gates/default.json`
- `scripts/admin-override.js`
- `src/api/server.js`
- `bin/cli.js`
- `public/dashboard.html`
- `tests/user-rules.test.js` (new)
- `tests/user-rules-engine.test.js` (new)
- `.changeset/user-managed-gates.md` (new)

## Detailed Implementation Plan

1. `scripts/user-rules.js`: `storePath(feedbackDir)` returns `path.join(feedbackDir, 'custom-gates.json')` through `assertScopedDataPath`. `readStore` returns `{version:1, rules:[]}` for a missing or unreadable file and ignores a symlink. `writeStore` takes the lock `custom-gates.json.lock` (create with `wx`, retry 5 times at 50 ms, stale after 10 s), writes `*.tmp`, renames. `create(input)` validates, builds `id = 'user-' + slug(name || pattern)` plus a 4-character suffix on collision, stamps times, and appends. `update(id, patch)` allows `name`, `pattern`, `toolNames`, `action`, `message`; `id` is immutable. `remove(id)` appends the rule to `custom-gates-removed.json`. `setDisabled(id, bool)`. Every mutation calls the audit trail recorder with `decision: 'override'` for disable and remove and `'rule-change'` for create and update (event shape copied from the `audit` helper in `admin-override.js`).
2. `gates-engine.js`: in `loadGatesConfig`, after the learned-gates block and before lesson checks, `if (!configPath && !tenantDataScope())` load `gatesFromRules(feedbackDir)` from `scripts/user-rules.js`. It returns enabled rules as `{ id, layer:'Execution', pattern, toolNames, action: rule.action === 'block' ? 'block' : 'warn', severity: 'high', message, source:'manual', scope:'project', userRule:true }`. Block rules add `hardDenyKey(id)` to `USER_BLOCK_GATE_KEYS` (cleared at the top of each load). `earnedHardBlock` gains `|| USER_BLOCK_GATE_KEYS.has(hardDenyKey(id))`. Add `custom-gates\.json` to `LEARNED_RULE_STORE_FILE`.
3. `config/gates/default.json`: extend the self-protect pattern with `custom-gates\\.json|custom-gates-removed\\.json`.
4. CLI in `bin/cli.js`: a `rulesCmd()` dispatcher placed in front of the existing `rules()` body, which stays for no subcommand. Mutations call `shellCallerLooksLikeAgent`; on true, print the refusal and exit 2. Add a line to the help list and a `Usage:` entry.
5. Server and page as in Plan item 6; the action handler reuses `ovr.CONFIRM_WORD` and returns `{ ok, message }` like the existing actions.
6. Tests: `user-rules.test.js` covers validation (empty, `.*`, bad regex, 301 characters, the 101st rule), create/update/remove/disable round trips, atomic write, tombstone, agent-shell refusal, id immutability, and no id shadowing of `force-push`. `user-rules-engine.test.js` covers: a warn rule warns on the next `evaluateGates` call with no restart; a block rule denies; editing the pattern changes the verdict on the next call; disabling and deleting stop it; a user rule cannot lift `force-push`; a Write to `custom-gates.json` is refused by the self-protect gate; `/override/action` refuses without a session or without APPROVE. After the tests, a real-browser run of the page and a CLI run in a temp project.
7. Changeset `.changeset/user-managed-gates.md` (minor).

## Accepted trade-offs

- Custom rules are not counted against the free-tier cap of three learned rules. Pricing is Igor's call; this adds no paywall and no price change.
- Regex only: no plain-English rule drafting in this slice.
