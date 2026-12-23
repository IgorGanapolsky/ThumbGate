# Parked: Kiro read allowlist and kept reply (23 Dec 2026)

Status: NOT for release. Coordinator decision, 2026-12-23 12:47 PM ET: leave the self-protect read allowlist and the kept-reply hook out of the next release, so the gate keeps behaving as on main.

Where the code is: branch `claude/kiro-selfprotect-reads` (allowlist) and `claude/kiro-last-reply` (kept reply, also holds the merged allowlist). Neither has a PR. Design doc: `docs/designs/2026-12-23-kiro-hook-hardening.md`, not stamped.

## Review results

Round 2 on the final text: comprehension GO (Majors: undefined terms, release scope, who creates `.thumbgate`), adversarial NO-GO.

## Open holes the adversarial reviewer found (traced by hand, untested)

Blockers
- B1: a `<>` redirect passes the allowlist, e.g. `printf '{...}%3000s' 1<>.kiro/hooks/thumbgate.json` overwrites the hook file. Fix: refuse every `>` except `>&digit` and `>/dev/null`, and `<>`.
- B2: a backslash or quote inside a flag defeats the `find` and `git` flag checks (`find .kiro -d'elete'`, `find .kiro -d\elete`, `git log --o\utput=...`). Fix: read the command with quotes removed and refuse any backslash when it names `.kiro`.

Majors
- M1: the kept reply goes into the shared `conversation-window.jsonl`; `hook-auto-capture` picks by text pattern with no session or age filter, so another session's thumb can carry it. Fix: remove the `source: kiro_agent_stop` lines after each capture, or pass the reply as explicit chat history. Add a reverse-order test.
- M2: the shared store `~/.thumbgate/kiro` mixes projects, including reply-derived lessons. State it plainly or key the store by folder hash.
- M3: the `.kiro` trigger misses globs without a literal `.k` (`~/.?iro/hooks`, `~/.*/hooks/*.json`).
- M4: file-tool check was case-sensitive; tool names beyond the four patterns are unverified.
- M5: `init --global` deletes a committed project hook file if its commands match; the doc says it does not.
- M6: `kiro-capture` ignored the payload `cwd` while `kiro-remember` used it.
- M7: reply files are written under the repo's own store, which may not be git-ignored.

A patch for B1, B2, M1, M4 and M6 was written (not applied) and auto mode refused running it. Nobody should apply it without the person's say-so on the gate code.

## What ships without this

The 6867 hook-schema fix and the shared-store work in 6861 do not depend on the allowlist or the kept reply.
