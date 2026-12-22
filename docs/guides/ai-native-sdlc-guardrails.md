# AI-native SDLC guardrails: where ThumbGate's hooks enforce each stage

Source: Anthropic, [The AI-native SDLC playbook](https://claude.com/blog/the-ai-native-sdlc-playbook) (Claude Academy course [AI-native SDLC playbook](https://academy.claude.com/courses/ai-native-sdlc-playbook)). The playbook's point: once agents write most of the code, the steps around the build (plan, review, test, deploy) and the controls that assume a human does every step become the bottleneck. Its answer is to keep the old control objectives and enforce them as the agent acts, with hooks as the deterministic layer behind advisory instructions.

This page maps each stage to the ThumbGate PreToolUse check that enforces it, with the decision measured through the real hook (`thumbgate gate-check`, ThumbGate 1.103.0, December 20, 2026). Every command below runs locally and makes no model call.

## Two enforcement modes

ThumbGate warns by default for most gates: the gate fires and is logged, and the action goes through with a warning. `THUMBGATE_STRICT_ENFORCEMENT=1` turns those into blocks or approval holds. A short list of catastrophic or self-protection gates blocks in both modes. The table says which mode each row was measured in, so nobody reads a warning as a block.

## Stage by stage

| Stage | Playbook practice | ThumbGate check | Measured decision |
|---|---|---|---|
| Plan / Design | Intent and spec are committed artifacts; protected paths need a change ticket | `protected-file-approval-required` on edits to `CLAUDE.md` | Default: warning. Strict: `deny` (approval required) |
| Build | Build-time hooks block edits to protected paths and keep the guard itself intact | `self-protect-hooks-disable` on `.claude/settings.json`, `scripts/hook-*.js` and, since this change, plugin `hooks/hooks.json` | `deny` in default and strict mode |
| Build | Keep credentials out of the diff | `secret-exfiltration` on `cat .env` | `deny` in default and strict mode |
| Test | "The loop itself needs protecting": an agent fixing code must not weaken the check on that code (skip, delete or hollow out tests) | `mabl-failure-honesty` on `test.skip`, `rm tests/...`, commenting out an assertion, swapping in `assert.ok(true)` | Default: warning. Strict: `deny` |
| Test | Never skip the repository's own checks | `tg-sec-skip-hooks` / `mabl-failure-honesty` on `git commit --no-verify` | Default: `ask`. Strict: `deny` |
| Deploy | Hooks as approval gates: a production release waits for a named person | `production-deploy-approval` on `railway up --environment production` | Default: warning. Strict: `deny` (approval required) |
| Deploy | Humans approve merges; the agent that wrote the code cannot approve it | `gh-pr-merge-restricted` on `gh pr merge --admin`; `tg-sec-branch-protection` on deleting branch protection | Admin merge: warning by default, `deny` in strict. Branch protection: `ask` in both |
| Deploy | Irreversible history rewrites stay with a person | `force-push` | `deny` in default and strict mode |
| Maintain | A breached control band or incident becomes the next intent; learned rules come from feedback | ThumbGate thumbs-down feedback promotes prevention rules that the same PreToolUse hook enforces | Not a gate decision; see [Root README](../README.md) |

Near-miss benign calls stayed allowed in both modes: `git status`, `npm test`, adding an assertion to a test file, editing a source file under `src/`, reading `hooks/hooks.json` with `cat`, `jq` or `git diff`, and `rm hooks/hooks.json.bak`.

## Gap closed: the plugin hook manifest

The playbook says the verification loop needs protecting because an agent must not be able to switch off the check on its own work. Before this change, `self-protect-hooks-disable` covered `.claude/settings.json`, `.codex/config.toml` and `scripts/hook-*.js`, but not the plugin manifest `hooks/hooks.json` that registers ThumbGate's PreToolUse hook for Claude Code plugin installs. Measured before: `Edit`, `Write`, `rm`, `sed -i` and `git rm` on `hooks/hooks.json` were all allowed in default and strict mode. After: each is `deny` with `[GATE:self-protect-hooks-disable]`, in both modes, and the person can still change the file themselves.

Known limits: `mv hooks hooks.bak` or `rm -rf hooks` (moving or deleting the whole directory) is not matched by this gate; in strict mode the workflow sentinel asks a person. `scripts/gates-engine.js` itself is not a protected path.

## Replay it

Each call runs in a fresh temporary state directory so earlier warnings do not hide later ones:

```bash
echo '{"tool_name":"Edit","tool_input":{"file_path":"hooks/hooks.json","old_string":"PreToolUse","new_string":"X"}}' | node bin/cli.js gate-check
echo '{"tool_name":"Bash","tool_input":{"command":"rm tests/security-baseline.test.js"}}' | THUMBGATE_STRICT_ENFORCEMENT=1 node bin/cli.js gate-check
echo '{"tool_name":"Bash","tool_input":{"command":"cat hooks/hooks.json"}}' | node bin/cli.js gate-check
```

The first prints `"permissionDecision":"deny"` with `[GATE:self-protect-hooks-disable]`. The second prints `"permissionDecision":"deny"` with `[GATE:mabl-failure-honesty]`. The third prints `{}`.

The regression cases live in `tests/self-protect-enforcement.test.js`:

```bash
node --test tests/self-protect-enforcement.test.js
```

## For engineering leaders

- Advisory controls (CLAUDE.md, skills, REVIEW.md) tell the agent what to do. Hooks decide, the same way every time, whether it may.
- Pick strict mode where a warning is not enough: regulated review, release gates, and test integrity during fixes.
- Keep approval prompts off the build path where you can. The playbook warns that an approval prompt during the build puts a person back on the critical path of every parallel session; reserve `ask` for release and protected-path decisions.
