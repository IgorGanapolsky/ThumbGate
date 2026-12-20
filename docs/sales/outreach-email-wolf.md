# Outreach email — wolf at the door

Version: v1.0.0 — 2026-12-20

Rules: one touch, help first, facts only, ledger + judge + duplicate check
before send. Personalize the first line with a real, verified detail from
their own post/issue. Never send to Hank/Joey/Chec.

---

Subject options:
- The correction your agent keeps re-learning
- Wrong DB, that was prod

Hi {{first_name}},

{{verified_personal_line — e.g. "Your post on stopping dangerous agent
commands is the exact failure I keep seeing."}}

The pattern I hear from teams running coding agents: it is not that the
model is dumb. It is that the same correction has to be made again in the
next session — and nobody has the bandwidth to stand guard over every
tool call. That repeat is the wolf at the door.

I built ThumbGate for that gap. Thumbs-down a command once ("Wrong DB,
that was prod") and it compiles the feedback into a deterministic
pre-action gate, so the next match is caught before it runs. Local-first,
free to start, honest about what it misses — it does not retrain the
model.

Install: `claude plugin install thumbgate --marketplace IgorGanapolsky/ThumbGate`
Site: https://thumbgate.ai

If it fits how your team works, I would value one blunt piece of
feedback: what would you change?

— Igor
