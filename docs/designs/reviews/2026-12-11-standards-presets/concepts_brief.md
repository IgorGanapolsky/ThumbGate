# Concepts brief: standards presets (first slice)

Assumptions (written by the author because no one was available to answer; derived from the repository, the coordinator's 11 Dec 2026 go-ahead and the CEO's 10 Dec 2026 direction):

- Goal: a person can see, per framework, which of its controls ThumbGate has a proven gate for and which it does not, and can opt in to a small set of extra warn-only gates that fill obvious holes.
- Honesty first: no framework body has audited ThumbGate. The words "compliant", "certified" and "meets" are never used. A control is `partial` only when a sample action is shown to fire a named gate; otherwise it is `not-covered` and listed openly. Nothing is marked fully covered in this slice because ThumbGate checks tool calls, which is one slice of any risk.
- Frameworks in slice 1: OWASP Top 10 for LLM Applications 2026 (published 4 Aug 2026) and NIST AI RMF 1.0 (category level). The OWASP agentic list is left out until its ten titles are read from the source (the page fetched did not list them). The NIST SI RMF 2.0 draft already has its own learn page.
- Opt-in only; warn-only only; no model call anywhere; no edit to `config/gates/**`, the engine or hooks. Presets live in the owner's extra-gates file, which the engine already reads.
- Proof is data plus one generic test: each mapped gate carries sample commands in the crosswalk, and the test runs each through `thumbgate gate-check` and requires the gate id to appear.
- Free for now: no entitlement code is touched. Whether Pro or Team gets the preset feed is decided with the continuous-research slice.
- Out of scope: the research job that opens PRs (later slice), public copy, other hosts, non-Bash tools, CIS and SOC 2 crosswalks.
