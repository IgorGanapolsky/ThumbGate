# ThumbGate gate for Freehand's `pre_bash` hook

Status: draft 1. Author: Claude (thread "Borrow Microsoft FreeHand ideas for ThumbGate"). Brief:
`docs/designs/reviews/2026-12-07-freehand-pre-bash-gate/concepts_brief.md`.

Glossary. "Freehand" is the open-source agent harness at github.com/microsoft/FreeHand (MIT, PyPI package
`freehand-ai`, alpha). It is not made by ThumbGate and ThumbGate is not affiliated with or endorsed by Microsoft.
"The model" is the LLM Freehand drives. "The person" is the human who installed Freehand. "The gate engine" is
`runAsync` in `scripts/gates-engine.js`, the code every ThumbGate host adapter calls to decide one tool call. "A host
adapter" is a small script that turns one host's hook payload into the Claude Code PreToolUse shape the engine reads
and turns the verdict back into that host's exit-code convention; `scripts/pax-hook-gate.js` (Pydantic AI Pax) and
`scripts/cursor-shell-gate.js` (Cursor) are the two existing ones. "Deny" means the engine's `permissionDecision` is
`deny` (catastrophic commands, secrets, ThumbGate's own files, thumbs-down holds); everything else is "warn" or
"allow". "Hook home" is the folder holding Freehand's `config.json`: `$FREEHAND_HOME` when set, else `~/.freehand`.

## Problem

Freehand gives the model one `bash` tool, no sandbox and no approval prompt (its security page says so). Every command
the model writes runs with the person's permissions the moment it is written. Freehand's only control point is a
user-configured `pre_bash` hook that can refuse a command. ThumbGate has no adapter for it, so a Freehand user gets none
of ThumbGate's checks (catastrophic commands, secrets in a command, thumbs-down rules) even though the harness leaves
exactly that slot open and ThumbGate already guards Claude Code, Cursor, Codex, Gemini and Pax the same way.

## Goals and non-goals

Goals: (1) one command, `thumbgate freehand-gate`, that Freehand can run as its `pre_bash` hook and that applies the
same gate engine and the same default policy as the other adapters; (2) `thumbgate init --agent freehand` wires it
into the person's config without disturbing anything else; (3) the model cannot remove the hook with an ordinary
shell edit of the config.

Non-goals: a sandbox; checking `post_bash`, `post_turn` or `on_session_start`; gating Freehand's MCP tools (they are
reached through bash, so the `pre_bash` command text already carries the call); claiming any measured effect on
Freehand's benchmark scores; making any statement about Microsoft.

Threat model. The adapter stops a mistaken or over-eager model from running a catastrophic command, sending a
secret, or repeating a thumbs-downed action. It is not a defence against a model that deliberately obfuscates a
command (for example through an interpreter) to slip past text matching, and it does not stop edits made by the
person. Freehand's own docs describe prompt injection from a hostile repository as a risk the harness does not remove;
this adapter narrows what a steered model can do through the gate engine's checks, no more.

## Facts about Freehand's hook (read from `freehand-ai` 0.1.3, `freehand/hooks.py`, 2026-12-07)

- Hooks live only in the person's `config.json` under `hooks.pre_bash`: a list whose items are a command string or
  `{"command": string, "timeout_s": number}`; default timeout 15 s, clamped to 1..120 s. A single string or object is
  also accepted in place of the list.
- The command is run through a shell, in the session's working directory. Its stdin is one JSON line:
  `{"event":"pre_bash","session":"<id>","cwd":"<dir>","command":"<text>"}`.
- A non-zero exit blocks the bash call. The reason handed to the model is stderr, else stdout, first 1000 characters.
- If the hook times out, or cannot start, Freehand also blocks the call (it fails closed).
- The model's own bash runs as the person, so it can rewrite `config.json`.

## Plan

`scripts/freehand-hook-gate.js` exports `runFreehandGate(stdinText)` and runs it when executed directly. It mirrors
`scripts/pax-hook-gate.js`:

1. Parse stdin as JSON. Bad JSON, or a payload with no string `command` when `event` is `pre_bash`: fail closed.
2. If `event` is present and is not `pre_bash`: exit 0 with no output, so one command can safely be listed under every
   Freehand event.
3. Self-protect check (below). A match denies with exit 2.
4. Build `{tool_name: "Bash", tool_input: {command}, cwd, session_id, thumbgate_host: "freehand"}` and call
   `runAsync` from the gate engine. Map the verdict: `deny` or `block` gives exit 2 with the reason on stderr; a warning
   gives exit 0 and the advisory text on stderr (Freehand discards stderr on success, so a warning is silent in
   Freehand; this matches the Pax adapter and is stated in the adapter README); anything else exits 0.
5. Any thrown error: exit 2 with "ThumbGate could not check this command (...), so it was blocked. Retry; if it keeps
   failing run: npx thumbgate doctor". The `thumbgate_host` field is a label only; the engine never grants anything
   because of it (see `docs/designs/2026-12-02-secret-approve-once.md`).
6. After a decision, record the same per-call timing the other adapters record via `recordHookTiming`, in a
   try/catch that never changes the decision.

Self-protect. `selfProtectReason(command)` returns a deny reason when the command both names a Freehand config path and
looks like a write. A "Freehand config path" is any token ending in `.freehand/config.json`, or `.freehand` alone, or
`config.json` after a `FREEHAND_HOME` expansion, or `$FREEHAND_HOME`, `~/.freehand`. A "write" is the same
`SHELL_MUTATION_RE` idea Pax uses: `rm mv cp tee truncate dd install ln chmod unlink rmdir`, `sed -i`, `perl -i`, or a
redirect `>`/`>>` aimed at such a path. A read (`cat ~/.freehand/config.json | jq .`) passes. Honest limit: unlike
Pax, a shell command cannot be inspected for "does the new text still contain the hook", so every shell write to the
config is denied, including harmless ones; the person edits their own config in an editor or with `freehand` settings,
neither of which goes through the model's bash. An interpreter (`python -c`) can still rewrite the file; the threat
model above says so.

`init`. `setupFreehand()` in `bin/cli.js` registered as `freehand` in `SUPPORTED_AGENTS` with `hookAgent: false`, and as
an auto-detected agent (found when `freehand` is on PATH or the hook home exists). It reads the config at
`<hook home>/config.json` (created when missing). If the file is not valid JSON it prints a message, sets exit code 1
and writes nothing. If any existing `hooks.pre_bash` item (string or object, in a list, a lone string or a lone object)
already mentions `freehand-gate`, it does nothing. Otherwise it normalises `hooks.pre_bash` to a list, appends
`{"command": "<canonical thumbgate command> freehand-gate", "timeout_s": 60}`, keeps every other key and every other
hook, and writes the file atomically (temp file in the same folder, then rename) keeping the original file mode.
The command comes from `canonicalCodexCliEntry(['freehand-gate'])` (the same auto-updating `npx` entry the Pax setup
uses) with each part single-quoted for the shell. `timeout_s` is 60 because Freehand blocks on timeout and a cold
`npx` start can exceed its 15 s default.

CLI. `thumbgate freehand-gate` in `bin/cli.js` reads stdin, calls `runFreehandGate`, writes stderr, exits with the code.
It is listed in the help text and in `scripts/cli-schema.js`.

## Alternatives considered

- Reuse `pax-gate` for Freehand: the payload shapes differ (`tool_name`/`args` against `command`), and a shared
  command would have to guess the host; two small adapters are clearer and each names its own self-protect target.
- A generic "shell hook" adapter for any host: right idea later, but each host's block convention and config home
  differ, and a generic adapter needs a design of its own. Not in this change.
- Writing the hook with a project-level file: Freehand reads hooks only from the user config, never from a repository,
  so there is no project file to write.
- Skipping self-protect: the model's bash can delete the hook in one command and the gate would be off for every later
  session; the cost of a deny on config edits is low.
- Exit 1 instead of 2: any non-zero blocks in Freehand; 2 matches the other adapters and ThumbGate's docs.

## Files

Edited or added by this change, by exact path:

- `scripts/freehand-hook-gate.js` (new)
- `bin/cli.js` (subcommand, `setupFreehand`, supported and detected agent lists, help text)
- `scripts/cli-schema.js` (command entry)
- `package.json` (`files` entry, `test:freehand-hook-gate` script, wired into `test`)
- `tests/freehand-hook-gate.test.js` (new)
- `tests/package-boundary.test.js` (file-count ceiling, with its dated comment)
- `tests/public-bundle-ratchet.test.js` (file-count ceiling, with its dated comment)
- `adapters/freehand/README.md` (new)
- `adapters/README.md` (one list line)
- `.changeset/freehand-pre-bash-gate.md` (new)
- `docs/designs/2026-12-07-freehand-pre-bash-gate.md` and `docs/designs/reviews/2026-12-07-freehand-pre-bash-gate/*`

## Detailed Implementation Plan

1. `scripts/freehand-hook-gate.js`: constants `EXIT_ALLOW = 0`, `EXIT_BLOCK = 2`; helpers `str`, `verdictToFreehand`
   (same logic as `verdictToPax`), `failClosed`, `selfProtectReason`, `freehandPayloadToPreToolUse`, `runFreehandGate`,
   `main`. Reuse nothing from the Pax file by import, to avoid coupling two adapters that may diverge; the duplicated
   verdict mapping is about 12 lines.
2. `bin/cli.js`: add `case 'freehand-gate'` next to `pax-gate`; add `freehand: { hookAgent: false, setup: () =>
   setupFreehand() }`; add the detected-agent row (`whichExists('freehand')` or `fs.existsSync(<hook home>)`); add the
   help line; `setupFreehand` as described, with a small `shellQuote` helper local to it.
3. `scripts/cli-schema.js`: `{ name: 'freehand-gate', description: ..., group: 'gates', flags: [] }` after `pax-gate`.
4. `package.json`: add `scripts/freehand-hook-gate.js` to `files` beside the Pax entry, the test script and the `test`
   chain entry after `test:pax-hook-gate`.
5. `tests/freehand-hook-gate.test.js`, run with an isolated state directory like the Pax test: a catastrophic
   command (`rm -rf /`) exits 2 with stderr text; a secret-bearing command exits 2; `ls -la` exits 0; `event:
   "post_bash"` with a catastrophic command exits 0; bad JSON and a missing `command` exit 2; the `thumbgate
   freehand-gate` subcommand agrees; `init --agent freehand` with `FREEHAND_HOME` pointed at a temp folder keeps
   existing hooks and other keys, writes one entry with `timeout_s` 60, is idempotent, and leaves invalid JSON alone
   with exit code 1; self-protect denies `rm -rf ~/.freehand`, `sed -i 's/x//' $FREEHAND_HOME/config.json`,
   `echo {} > ~/.freehand/config.json` and allows `cat ~/.freehand/config.json | jq .` and an unrelated
   `config.json`.
6. Ceilings: run the two ceiling tests, raise each by the real count of new shipped files, with the dated comment.
7. `adapters/freehand/README.md`: what it does, set-up commands, the manual JSON, the timeout note, the silent-warning
   note, the self-protect limit, the "not affiliated with Microsoft" line, the alpha status of Freehand. `adapters/README.md`: one line.
8. `.changeset/freehand-pre-bash-gate.md`: patch, one sentence.
9. Run `npm run test:freehand-hook-gate`, the two ceiling tests, `npm run test:cli-schema`, `npm run test:shipped-js-syntax`,
   `npm run test:package-boundary`-style tests named by the ship gate, and `node scripts/design-review-gate.js verify`.

Rollback: delete the one hook entry from the person's `config.json`, or run `npx thumbgate uninstall` equivalents; the
adapter holds no state beyond the shared timing log.

Honest verification limit: no Freehand binary is run in CI; tests feed the documented payload to the adapter. A real
Freehand session check is done by hand once, with `FREEHAND_HOME` in a temp folder, and reported as such.
