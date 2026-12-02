# Proof-checked blocks (from Amazon Science, "Mathematical proof powered by AI, and no hallucinations")

Source: Hanno Becker and Larry Paulson, Amazon Science, 18 Nov 2026,
https://www.amazon.science/blog/mathematical-proof-powered-by-ai-and-no-hallucinations

## What the post says

- An AI agent (Claude) writes proofs in the Isabelle proof assistant, connected over MCP (AWS's AutoCorrode suite:
  I/Q, I/R, Isabelle Assistant).
- Hallucination is stopped by checking, not by trusting the model: "a computer checks their proofs, with checking
  interleaved with generation to keep the agent on track."
- Proofs are written in a formal language that a machine can check and a person can read (Isar).
- The post reports no success rates or benchmarks. It does not claim the checker confirms that a formal statement says
  what the person meant; the checker confirms the proof of the statement as written.

## What ThumbGate takes from it

Isabelle follows the LCF design: a large, clever, untrusted part searches for proofs, and only a small kernel that
does not share its code can accept one. ThumbGate's gate engine is the large part. `scripts/block-proofs.js` adds the
small part:

1. For each deny (and, with `--warn`, each warning) in `audit-trail.jsonl`, the engine's own match surfaces are
   searched for a witness: which text the gate's pattern matched, and where.
2. The witness becomes a certificate: gate id, sha256 of the pattern, the text, the span.
3. The kernel (`checkCertificate`, about 40 lines) recompiles the pattern itself and re-checks the match at that exact
   span. Only an accepted certificate counts as proven.

`thumbgate prove-blocks` reports a proof rate over pattern blocks and lists:

- blocks that cannot be re-derived today (the rule changed since, or the log cut the command at 200 characters);
- proven blocks whose match runs across a command separator outside quotes: the rule matched by stitching two
  commands together, a likely false block;
- blocks proven only on text the engine derived (a variable expanded, `sh -c` unwrapped), with the derivation named,
  because that step is trusted, not checked.

The article's caveat carries over unchanged: a proof shows the rule's pattern matched. It does not show the rule says
what the person intended. The report says so.

## First run on a real log (2 Dec 2026)

75 deny/warn rows from the owner's `~/.thumbgate/audit-trail.jsonl` (rows naming the off-limits work folder were left
out before the file was copied):

| Bucket | Rows |
| --- | --- |
| proven on the exact input | 16 |
| proven on derived text | 1 |
| unprovable today | 1 (command cut at 200 chars in the log) |
| no catalog rule (built-in code checks such as secret-exfiltration, PR-thread check) | 57 |

Proof rate over pattern blocks: 94.4% (17 of 18).

One proven block was flagged as a likely false block: `self-protect-kill` matched a command shaped like
`pkill -f <another app>; sleep 1; nohup bash "$HOME/.thumbgate/<script>"`. The kill targeted another app; the
pattern's `.*` ran past the `;` into a later command that only mentions the ThumbGate folder. Narrowing that pattern
is a separate change: it must still catch `kill $(pgrep x | grep thumbgate)`, which has a `|` inside `$(...)`.

## Not done here

- Certificates are not yet attached to the live deny message. That changes gate output and needs a design review
  (`config/design-review-policy.json`).
- Built-in code checks (secret scan, hard floor) have no pattern to re-check; proving them would need the unredacted
  input and the state at the time, which the log does not keep on purpose.
