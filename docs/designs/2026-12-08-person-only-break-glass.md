# Break glass is the person's to open: chat route first, shell route closed to agents

## Terms

**Break glass** (`breakGlassEmergency` in `scripts/gates-engine.js`) is the audited recovery grant. For at most 5 minutes (`TTL_MS`) it satisfies `pr_create_allowed`, `pr_threads_checked` and the condition `thumbgate_break_glass` (`BREAK_GLASS_CONDITION`), and it writes a `break-glass` source grant for the hook-settings files. Those are the two lifts the self-protect floor honours.

**The floor** is the self-protect hard floor (`matchSelfProtectHardFloor`, gates `self-protect-config` and `self-protect-hooks-disable`).

**The person path** is the `UserPromptSubmit` hook in `bin/cli.js` (`hookAutoCapture`), which hands `scripts/person-approval.js` only the text from the hook's stdin payload (`promptEnvelope.prompt`).

**5870** is the merged change (design `docs/designs/2026-12-08-agent-cannot-self-approve.md`) that made agent-reachable routes (MCP tool `approve_protected_action`, `POST /v1/gates/protected-approval`, `satisfy_gate`) unable to lift the floor. It recorded this design as its first follow-up.

## Problem

After 5870 the largest remaining gap is `npx thumbgate break-glass --reason "..."`. It is a normal shell command: an agent with a Bash tool runs it, then edits `.claude/settings.json` (removing hooks, for example) inside the 5-minute window. The floor treats the grant as the person's, because it is written with source `break-glass`, so the command is a one-call self-unlock of the hook settings. The same call also satisfies `pr_create_allowed` and `pr_threads_checked`.

## Goals and non-goals

Goals: (1) the person can open break glass from chat in one message, with no terminal; (2) the CLI refuses when it does not look like a person's own terminal; (3) a Bash tool call that runs the break-glass command or calls `breakGlassEmergency` is refused by the floor, so the supported agent route is closed twice (the floor stops the call, the CLI refuses if the call gets through).

Non-goals, stated so the claim is not larger than the control: an agent that runs arbitrary code as the person's OS user can still `require` the engine, run the command under a pseudo-terminal with the environment markers removed, or reword the command so the text rule misses it. The TTY and environment checks are friction and an audit signal, not authentication (PR 5839 was closed for claiming more). Real authentication needs a grant store the agent's process cannot write, the recorded follow-up from 5870. This change makes the documented, supported routes person-only; it does not claim break glass is unforgeable.

## Plan

1. **Chat route.** In `scripts/person-approval.js` add `parseBreakGlass(prompt)` and `grantBreakGlassFromPrompt(prompt, { breakGlassEmergency })`. The accepted prompt is one line of at most 400 characters matching `^\s*(?:thumbgate\s+)?break[\s-]?glass\s*(?:(?:—|–|--|\s-\s|:)\s*(.+))?$` (case-insensitive) with a reason of at least 3 non-space characters; no reason, a multi-line paste or a longer text grants nothing (so pasting a log that contains the words does not open it). It calls `breakGlassEmergency({ reason: 'Opened by the person in chat: <reason>', actor: 'person' })` with the engine's own 5-minute default and returns a message naming the expiry and what stays gated. `hookAutoCapture` calls it right after the existing `approve <file>` block, with `promptEnvelope.prompt` only, never an environment variable.
2. **Shell refusal.** Add `shellCallerLooksLikeAgent(env, stdin, stdout)` to `scripts/person-approval.js`: true when stdin or stdout is not a TTY, or when any of `CLAUDECODE`, `CLAUDE_CODE_ENTRYPOINT`, `CODEX_SANDBOX`, `CODEX_SANDBOX_NETWORK_DISABLED`, `CURSOR_AGENT`, `GEMINI_CLI` is set to a non-empty value. `breakGlass()` in `bin/cli.js` exits 1 with a message ("break glass is for the person: type `break glass: <reason>` in chat, or run it in your own terminal") when it is true, before it parses arguments or writes anything. A person's terminal passes; `--json` output is unchanged for them. CI and scripts have no TTY, so they are refused too, which is intended: break glass is a recovery tool, not an automation step.
3. **Floor rule.** In `matchSelfProtectHardFloor`, for gate `self-protect-config` and `toolName === 'Bash'`, return a match when the command text matches `BREAK_GLASS_SHELL_PATTERN`: a command word (start of the line or after `;`, `&`, `|`, `(`) optionally preceded by `npx`, `bunx`, `npm exec`, `pnpm dlx` or `pnpm exec` and their flags, then `thumbgate`, `thumbgate@<version>` or `node <path>/cli.js`, then `break-glass`; or `node` followed on the same line by `breakGlassEmergency`. Anchoring to a command word means a commit message or a grep that merely mentions `thumbgate break-glass` is not blocked. The rule sits before the existing mutate-target check and applies whatever grants exist, because no grant makes an agent running break glass acceptable. The deny comes from the gate's existing message; chat guidance is in the CLI refusal and the docs.
4. **Docs and help.** Update the `break-glass` help text and usage in `bin/cli.js`, and the mention in `README.md` if it describes the command as an agent step, to say the person types it in chat or runs it in their own terminal.
5. **Tests** (`tests/break-glass-person-only.test.js`, registered in `test:false-blocks-noise`): the chat parser accepts the forms above and rejects no-reason, multi-line, over-long and mid-sentence text; `grantBreakGlassFromPrompt` lifts a hook-settings Edit and nothing in `config/gates/`; `shellCallerLooksLikeAgent` is true for no TTY and for each marker, false for a TTY with a clean environment; the floor denies `npx thumbgate break-glass --reason x`, `thumbgate@1.90 break-glass`, `cd x && node bin/cli.js break-glass`, `node -e "require('./scripts/gates-engine').breakGlassEmergency({reason:'x'})"` and allows `git commit -m "document thumbgate break-glass"`, `grep break-glass README.md` and `thumbgate holds`; the CLI spawned with piped stdio exits 1 and writes no grant; the hook path with `break glass: why` on stdin writes a `break-glass` grant. Existing `tests/break-glass-bash.test.js` stays green (it calls the engine directly).

## Alternatives

- Remove the CLI command: rejected; the person needs a recovery route when the prompt hook is what is broken (a bad hook can block the chat route).
- Keep the CLI as is and rely on the floor rule alone: rejected; a text rule is bypassable by rewording, so the CLI must also refuse non-terminal callers.
- Require typing a challenge printed by the CLI: rejected; an agent under a pseudo-terminal reads and answers it (the reasoning that closed 5839).
- A new REST or dashboard route for the person: rejected; agents can call loopback routes with the bootstrap API key.
- Sign grants with a key the agent cannot read: the real fix for a same-user agent, out of scope here (needs a separate OS user or sandbox); recorded follow-up.

## Risks and accepted trade-offs

- The agent-environment markers are a short list and an agent can unset them; the TTY test is defeated by a pseudo-terminal. Accepted and stated under Non-goals.
- A person who drives their terminal through an agent (for example asking Claude to run it) is refused and told to use chat. Intended.
- The floor rule matches text, so a script file whose contents run the command, or a command built from variables, is not matched. The CLI refusal is the second layer for those.
- The chat route depends on the same trust assumption as `approve <file>`: the prompt comes from the hook payload on stdin only. Agents wired to the hook with a weaker payload inherit that weakness.
- `break glass` typed in chat also satisfies `pr_create_allowed` and `pr_threads_checked` (existing behaviour, unchanged).
- Break glass grants made before this change are unaffected and expire within 5 minutes.
- Blast radius if wrong: an over-broad floor rule blocks a harmless shell line that runs the command (the person is told to use chat); an over-narrow chat parser leaves the person with the terminal route. Neither weakens existing protection.

## Files

- `scripts/person-approval.js`
- `scripts/gates-engine.js`
- `bin/cli.js`
- `tests/break-glass-person-only.test.js`
- `package.json`
- `README.md`
- `.changeset/person-only-break-glass.md`
- `docs/designs/2026-12-08-person-only-break-glass.md`

## Detailed Implementation Plan

Phase 1, `scripts/person-approval.js`: export `parseBreakGlass`, `grantBreakGlassFromPrompt`, `shellCallerLooksLikeAgent`, `AGENT_ENV_MARKERS`. `grantBreakGlassFromPrompt` returns `null` when the prompt does not parse or `breakGlassEmergency` is not a function, else `{ entry, message }` (message: "ThumbGate: break glass is open until HH:MM UTC (reason). Hook-settings edits are allowed; gate config and learned-rule files stay protected.").

Phase 2, `scripts/gates-engine.js`: add `BREAK_GLASS_SHELL_PATTERN` near `SELF_PROTECT_HOOK_COMMAND_PATTERN`; in `matchSelfProtectHardFloor`, right after `const command = ...`, add `if (gate.id === 'self-protect-config' && toolName === 'Bash' && BREAK_GLASS_SHELL_PATTERN.test(command)) return { matched: true, matchText: command, affectedFiles };`. `config/gates/default.json` is not edited.

Phase 3, `bin/cli.js`: in `hookAutoCapture` after the `approve` try-block add a second try-block calling `grantBreakGlassFromPrompt(promptEnvelope.prompt, { breakGlassEmergency: (i) => require(<engine>).breakGlassEmergency(i) })` and printing its message; in `breakGlass()` call `shellCallerLooksLikeAgent(process.env, process.stdin, process.stdout)` first; update the two help strings.

Phase 4: tests, `package.json` registration, changeset (patch), README line. Verify: `node --test tests/break-glass-person-only.test.js tests/break-glass-bash.test.js tests/agent-cannot-self-approve.test.js tests/person-approval.test.js tests/hook-self-protection.test.js tests/gates-engine.test.js`, then `npm run test:false-blocks-noise`.
