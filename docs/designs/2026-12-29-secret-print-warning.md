# Warn when a command would print a secret

## Problem

A 50-case allow/block round (30 leaks, 20 safe commands, fake values) showed that `echo "$OPENAI_API_KEY"`, `printenv`, `process.env` and `os.environ` dumps passed the default gates silently. The value lands in the terminal and in the agent transcript. The same round showed a false deny: `scp` of `~/.ssh/id_ed25519.pub`.

## Goals and Non-Goals

Goals: tell the agent, before the command runs, that it is about to print a secret, and give a safer command. Stop treating SSH public keys as credentials. Never weaken an existing deny. Non-goals: blocking, a full shell parser, detecting secrets typed into commit messages or URLs.

## Proposed design

In the default mode a warning does not stop the command: the text is added to the agent's context for that call (`additionalContext`), and the person sees it where their host shows hook context. Under `THUMBGATE_STRICT_ENFORCEMENT` the existing `strictWarningsAsk` in `scripts/gate-check-core.js` turns warnings that mention a secret into an approval prompt (a deny on hosts that cannot prompt: Codex, Cursor strict). Strict mode is also on with `THUMBGATE_GOVERNANCE_MODE=live`. This is one prompt per session, not a lock: see the warning budget under Risks.

1. `secretPrintAdvisory(toolName, toolInput)` in `scripts/gates-engine.js`, Bash only. It returns null or `{ decision: 'warn', gate: 'secret-print', severity: 'high', message: 'This prints a secret into the terminal and the agent transcript. Check that it is set instead: test -n "$NAME".' }` (strict mode matches on the word secret in that text). It is NOT a gate in `default.json`. `run` and `runAsync` push its result onto the existing `advisories` list, which `mergeAdvisories` applies after every check: a blocking result is returned unchanged, a warning gets the text appended, and no result becomes a warning. So it cannot pre-empt learned gates, the memory guard or any later deny.
2. The command is split into segments on `; & | newline` outside quotes, and each segment is judged together with the command it pipes into.
3. Warns for: `echo`/`printf` of a variable whose name contains API_KEY, APIKEY, SECRET, TOKEN, PASSWORD, PRIVATE_KEY or ACCESS_KEY (names with _FILE, _PATH, _DIR, _NAME, _ID, _URL or _TTL after the word are excluded); bare `env`/`printenv`, `printenv` of such a name, `env|printenv | grep` for a secret word; `gh auth token` unless piped to a consumer that does not display it (the shared list, `pbcopy`, `xclip`, `wl-copy`, `gh secret set`); `docker inspect` of `.Config.Env`; `node -e/-p` or `python -c` printing the whole environment or such an entry.
4. Quiet for: output redirected to a file (not to /dev/stderr, stdout or tty); piped into `wc`, a sha tool, `grep -q`, `cut -d= -f1` or a `--password-stdin`/`--with-token` consumer; `${VAR:+set}`, `${#VAR}`, single-quoted or backslash-escaped `$VAR`.
5. Public keys: in `scripts/security-baseline.js`, `SSH_PUBLIC_KEY_RE` matches only a path ending in `.pub` directly under `.ssh/`, so a like-named file elsewhere keeps the old checks. Only such paths skip the baseline credential checks, at three sites: `tg-sec-credential-store` (denies reading credential files) and `tg-sec-exfiltration` (denies copying them to a remote host; it caused the false deny). The `secret-egress` gate pattern (credential plus network tool) gets `(?![\w*?-]*\.pub(?![\w.*?\[{-]))` (so globs like `id_*.pub` pass) after each of its `id_rsa`, `id_ed25519` and `.ssh/id_` alternatives (so `id_rsa.pub.bak` still matches), mirrored verbatim in `public/js/connect-panel.js`, which a test keeps identical.

## Alternatives

- A declarative `warn` gate at the end of `default.json`: rejected in review, because learned and extra gates load after it and a warn returns early.
- Deny instead of warn: rejected, name matching has false positives.
- Exempt every `*.pub`: rejected, `.env.pub` would become copyable.

## Risks and accepted trade-offs

- The advisory is not written to gate statistics or the audit trail.
- The existing warning budget (`scripts/warn-budget.js`) applies, except on the Cursor shell path: a repeat in the same session, or one past the session limit, is not shown and does not prompt. So a `printenv` the person declines in strict mode runs without a prompt if retried in that session, and each shown warning uses one session slot. When appended to another gate's warning, the text shares that warning's budget entry and can be hidden before it was ever shown, or clipped.
- A lead `secret-print` warning can reach the existing Slack notifier.
- Only hook paths that call `run`/`runAsync` get it; the standalone settings-only floor in `scripts/hook-pre-tool-use.js` does not. Commands over `MAX_COMMAND_SCAN_CHARS` are not scanned.
- A redirect in a later pipe stage (`env | sort > f`) still warns.
- Segment text matching: a quoted example can warn; unusual quoting can slip through.
- Not covered: `set -x`, `docker run -e`, `docker build --build-arg`, secrets typed into commit messages, comments or URLs, lowercase variable names, `bash -c` wrappers, command substitution inside `echo`.
- A private key renamed to `.pub` under `.ssh/` would be treated as public.
- Undo: revert the change; no stored state.

## Files

- `scripts/gates-engine.js`
- `scripts/security-baseline.js`
- `config/gates/default.json`
- `public/js/connect-panel.js`
- `tests/secret-print-gate.test.js`
- `package.json` (adds the test to `test:gates`)
- `.changeset/secret-print-warning.md`

## Detailed Implementation Plan

1. `gates-engine.js`: add `secretPrintAdvisory`, push it in `runCore` and `runAsyncCore` after the hard floor, export it and `mergeAdvisories`.
2. `security-baseline.js`: add `SSH_PUBLIC_KEY_RE`; use it in the reader-command deny, the scp/rsync/sftp deny and `checkReadPath` (the Read-style path tools).
3. `default.json` and `connect-panel.js`: the `secret-egress` lookaheads.
4. `tests/secret-print-gate.test.js`: warn and quiet cases, a blocking result stays unchanged, suffixed public keys allowed (Bash and the Read tool), private key and `.env.pub` denied, `gh auth token | tee` and `| cat` warned, public-key globs allowed, and `run`, `runAsync` and strict mode end to end.
5. Run `node --test tests/secret-print-gate.test.js tests/connect-panel.test.js tests/security-baseline*.test.js tests/gates-engine.test.js tests/default-*.test.js`.

<!-- design-review
verdict: GO
doc_sha256: 690ebba1b338f1594fe9c35ebf773a7ee9bbe8cf464f1972b91216db95a8381b
author_run: session_01XTbxEaXdAce34qZ7tP48qQ
stamped_at: 2026-12-29T23:04:01Z
egm_commit: d306fb1fe813115d2ee5da11abb3fc949f4962ee
review comprehension: docs/designs/reviews/2026-12-29-secret-print-warning/comprehension.md
report_sha256 comprehension: c9707814248020cd2a4c4f729de3bc4555a1a075bbd315adbd4b9218efe29197
review adversarial: docs/designs/reviews/2026-12-29-secret-print-warning/adversarial.md
report_sha256 adversarial: 3c5aafad79c84f23dd4925cc4c878a4ad9acf8856afcd9339acf52412ffaf948
review readiness: docs/designs/reviews/2026-12-29-secret-print-warning/readiness.md
report_sha256 readiness: d84317c8e4a87793cdc7f65ae2d42454d4b0233a78a6b2bcc2ddcf9804306e5b
-->
