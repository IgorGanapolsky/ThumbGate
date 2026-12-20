# Outbound hooks — standing rules vs. deterministic gates

Version: v1.0.0 — 2026-12-20

Templates for VPs of Engineering / CTOs at 5–100 seat teams committing
`CLAUDE.md` / `AGENTS.md`. Claims are deliberately softened to what the
product does today: low-latency local checks (no model/network round trip at
gate time), policy evaluated outside the model for covered commands, and
honest limits (not a sandbox). Never restore absolute-latency, immunity,
connector-count, or absolute-prevention claims.

## Send queue rules (binding)

- Queue a send only when the lead is verified: real signal (repo file, job
  post, or public post), a public contact route, dedupe + DNC clear.
  Never guess an email address.
- Ledger-first, draft-judge, 15-minute same-side and 24-hour duplicate
  checks before every send. One touch per thread per 24h.
- Caps: max 3 GitHub replies/day, max 3 X/LinkedIn replies/day. Email only
  through the send gate.
- Never-send: Hank / Alisson Miller, Joey / Joseph Nehme-Rahme, Chec Llanas.
  Jennie Farshchian and Francesco Rosciano are paste-only.
- Pricing if asked: Free local CLI, Pro $19/mo ($149/yr), Team $24/seat/mo.
  The pilot is request-only; never quote a pilot price in outbound.
- Naming: Grok Build, not Cursor, in new copy.

Queue status 2026-12-20: 0 sends queued from these templates. Recon for
verified org leads hit the GitHub code-search rate limit and the Carly
top-3 (Nahuel990, avjaarsveld, lukehutch) are already queued for Dec 21
under the GitHub cap. Fill `{{...}}` only from verified signals, then queue.

## Variant A — Cold email (teams committing `CLAUDE.md` / `AGENTS.md`)

Subject: `CLAUDE.md` rules vs. deterministic gates at {{Company}}

Hi {{FirstName}},

Noticed your engineering team is standardizing agent workflows around
`{{RepoFile}}` in `{{RepoName}}`.

As teams pair Claude Code with proactive orchestrators like Claude Duet —
parallel sessions and connector-driven background tasks — a gap opens up:
markdown instructions and prompt-level "standing rules" are still
probabilistic. Prompt injection from an external connector or a noisy
context window can talk the model past `CLAUDE.md` toward an unintended
`git push --force`, cloud CLI mutation, or secret leak while nobody is
watching the terminal.

We built ThumbGate (thumbgate.ai) to put a deterministic `PreToolUse`
execution gate underneath Claude Code and multi-agent harnesses:

- Silent on reads/tests: no alert fatigue on safe local operations, and no
  model or network round trip at gate time.
- Hard check on blast radius: covered shell, git, and API mutations are
  evaluated against deterministic policy-as-code before execution.
- Closed-loop learning: a thumbs-down with a reason proposes a rule (and a
  `CLAUDE.md` update) for a human to confirm, so the same class of mistake
  gets caught next time.

Honest limit: it only checks the commands its gates cover — it is not a
sandbox.

Open to a 2-minute walkthrough, or grabbing the open-source CLI hook, to see
how it wraps your current `{{RepoFile}}` setup? If your devs are fully
sandboxed with no local prod/staging credentials, this may not bite yet —
happy to hear that too.

Best,

Igor Ganapolsky

Founder, ThumbGate (thumbgate.ai)

## Variant B — Short LinkedIn / X DM (founder-to-CTO)

Hey {{FirstName}} — saw your team is leaning into `CLAUDE.md` / agentic
coding workflows.

Quick question as people start pairing Claude Code with proactive
orchestrators like Claude Duet: are you relying on prompt-level rules to
stop risky shell/cloud mutations, or enforcing local `PreToolUse` hooks?

Built an open-source deterministic safety gate (thumbgate.ai) that checks
covered high-blast-radius tool calls before execution — policy evaluated
outside the model — and turns every thumbs-down into a proposed rule update
for `CLAUDE.md`. Happy to send the repo if useful.
