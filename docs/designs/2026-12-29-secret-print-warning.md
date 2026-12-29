# Warn when a command would print a secret

## Problem

A 50-case allow/block round (30 leaks, 20 safe commands, fake values) showed that `echo "$OPENAI_API_KEY"`, `printenv`, `process.env` and `os.environ` dumps passed the default gates silently. The value lands in the terminal and in the agent transcript. The same round showed a false deny: `scp` of `~/.ssh/id_ed25519.pub`.

## Proposed design

1. Add one declarative gate `secret-print` (`action: warn`, severity high, Bash only) to `config/gates/default.json`. It matches: `echo`/`printf` of a variable whose name contains API_KEY, APIKEY, SECRET, TOKEN, PASSWORD, PRIVATE_KEY or ACCESS_KEY (a quoted printf format may come first); bare or secret-named `printenv`; `env|printenv | grep <secret word>`; `gh auth token` unless piped into something other than `tee`; `docker inspect ... .Config.Env`; `node -e/-p` and `python -c` printing the whole environment or a secret-named entry.
2. Quiet on: `${VAR:+set}`, `--password-stdin`, `--with-token`, output redirected to a file, `grep -q`, a single-quoted or backslash-escaped `$VAR`.
3. The gate is the LAST entry of the list. `evaluateGates` returns on the first matching gate, including a warn, so anything earlier would pre-empt later deny rules. A test asserts the position.
4. Public keys: a path is a public key only if it ends in `.pub` and is under `.ssh/` or is named `id_rsa*`, `id_dsa*`, `id_ecdsa*` or `id_ed25519*` (`SSH_PUBLIC_KEY_RE` in `scripts/security-baseline.js`). Only those skip `tg-sec-credential-store` and `tg-sec-exfiltration`. `.env.pub` and other `.pub` names stay protected. The `secret-egress` pattern gets the matching negative lookaheads.

## Alternatives

- Deny instead of warn: rejected, only catastrophic commands hard-block and name-based matching has false positives.
- Parse the shell and track variables: rejected as far more code for an advisory.
- Exempt every `*.pub`: rejected, `.env.pub` would become copyable.

## Accepted trade-offs

- Text matching per shell segment: a quoted example of a command can warn, and pipes into hashing or counting tools still warn.
- Not covered: `set -x`, `docker run -e`, `docker build --build-arg`, secrets typed into commit messages, comments or remote URLs, lowercase variable names, redirects to `/dev/stderr` or `/dev/tty`.
- A private key deliberately renamed to `.pub` under `.ssh/` would be treated as public.

## Files

- `config/gates/default.json`
- `scripts/security-baseline.js`
- `public/js/connect-panel.js` (verbatim copy of the secret-egress pattern)
- `tests/secret-print-gate.test.js`
- `package.json` (adds the test to `test:gates`)
- `.changeset/secret-print-warning.md`

## Detailed Implementation Plan

1. Append the `secret-print` object after the current last gate.
2. Add `SSH_PUBLIC_KEY_RE` next to `STRONG_SECRET_PATH_RE` and use it in the two conditions.
3. Mirror the `secret-egress` lookaheads in `public/js/connect-panel.js`.
4. Tests: matching and quiet cases for the pattern, gate position, public key allowed, private key and `.env.pub` still denied. Run `node --test` on the new test, `connect-panel`, `security-baseline*` and `gates-engine`.
