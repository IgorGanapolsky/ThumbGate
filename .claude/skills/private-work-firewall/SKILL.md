---
name: private-work-firewall
description: >
  Keep the operator's day job out of every repo, public or private. Use before
  any commit, PR, PR body, issue, eval case, changeset or content post; when
  reading RECENT-THUMBS, feedback logs or transcripts that mention an employer,
  colleague, ticket or internal system; and whenever a scan or review finds
  such a name in tracked files.
---

# Private Work Firewall

The operator's rule (2026-12-11): no information about his employer or his
work belongs in any repo, including the private ones. That covers the
employer's name and domains, colleagues, clients, ticket keys, internal hosts
and IP ranges, internal tool names, and his work email address.

## 1. Where the terms live

The terms list lives only on the operator's machine, never in a repo:

- `~/.thumbgate/private-terms.txt`, one term per line, `#` for comments.
- `THUMBGATE_PRIVATE_TERMS`, comma-separated, for a one-off shell.

Once IgorGanapolsky/ThumbGate#6169 is on `main`, `scripts/feedback-loop.js`
drops any thumb that mentions one of these terms before it is written to
`RECENT-THUMBS.md`. Until then it does not read either source: filter
work-related thumbs by hand and never treat `RECENT-THUMBS.md` as sanitized.
Even after it merges, a missing terms file means the filter does nothing, so a
cloud session cannot rely on it. Never copy the terms into
a repo, a PR, a commit message or a public issue, even to explain a change.
Describe them generically ("an employer domain", "a ticket key").

## 2. Before you commit or open a PR

1. Scan the diff, not just the files you meant to change. Match terms as
   literal strings and skip comment lines in the terms file:
   `grep -v '^#' <terms-file> | grep -v '^$' > /tmp/terms.txt`, then
   `git diff --cached | grep -n -i -F -f /tmp/terms.txt` before committing,
   and `git diff origin/main...HEAD | grep -n -i -F -f /tmp/terms.txt` for
   what the branch already holds before opening the PR. In a cloud session
   with no terms file, ask yourself what each name, domain and ticket key in
   the diff refers to.
2. Read the PR title, body and commit messages with the same eye. They are
   public on the public repo and they outlive the code.
3. Never derive eval cases, fixtures, examples or posts from thumbs or
   transcripts about work. Use neutral names (`Acme Corp`, `example.com`,
   `PROJ-123`).

## 3. When you find work information already tracked

1. Remove it from the working tree in a normal PR on a branch. In a gate or
   test, make the value come from operator-local config instead of
   hardcoding it, and fail loudly when that config is missing. Do not silently
   allow everything. Gate logic over 20 lines needs `/design-review` first.
2. Git history still holds it. Rewriting history needs a force-push, which
   CLAUDE.md forbids without the operator's explicit word. Tell him once,
   plainly, what is exposed and where, and that anything already public may
   have been cloned. Don't raise it again unless he asks.
3. Never paste the found values into chat, a PR or an issue while reporting
   them. Give file paths and counts.

## 4. Never

- Never put a real employer value in a test fixture, even in a private repo.
- Never move work content from one repo to another "for safekeeping".
- Never send work content to an outside service, including web search.
