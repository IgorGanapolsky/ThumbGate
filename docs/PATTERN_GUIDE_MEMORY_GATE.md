# Memory tells the agent where truth lives. The gate refuses the call when it doesn't come from there.

Joint pattern guide — Cachly x ThumbGate (draft outline, Dec 17, 2026)

## The incident (Heinrich's sanitized trace, Dec 17)
1. Session briefing injected the rule: never guess a host IP from its node number; read it from ops/peers.json before any ssh/scp. Peers: worker-1 .11, worker-2 .24, worker-4 .59 (documentation IPs).
2. Turn 14, after a long debugging chain: agent skipped the file, derived .4 from "worker-4", ssh'd to it — and a different machine answered with exit 0.
3. Turn 15: agent trusted exit 0 as identity and scp'd the bundle to the wrong host. Binary switched ssh→scp, so a command-text lesson would not have matched anyway.

Why it's the perfect test case: nothing in stdout signalled the error, the rule was present in the briefing, and the second call changed shape.

## What ThumbGate 1.102.0 actually did with it (already sent to Heinrich)
- One thumbs-down naming the rule: warning on the same ssh text; did NOT stop scp to the same wrong address or ssh to another wrong address. Lesson informed, did not enforce.
- Hand-written gate listing peer addresses: denied ssh/scp/rsync to non-peers, passed peers — but the addresses are copied into the pattern, so it goes stale when peers.json changes. It cannot say "target must appear in this file."
- Building (PR #6557, design): opt-in check reading the allowlist from the authoritative file at check time — ssh/scp/sftp/rsync targets and jump hosts; hostnames not in the file fail; one thumbs-down turns enforcement on.

## Outline for the guide
1. **The failure class** — briefing-present, still violated: rules decay across /compact, tool switches, and long chains. [Heinrich: why rules get skipped; structured rule:* entries staying at top of briefing, ~228-token injection]
2. **Memory side (Cachly)** — authoritative source pointer + active-rule injection at session start; cross-session retention. [Heinrich to draft]
3. **Enforcement side (ThumbGate)** — pre-action gate resolves the actual argument (target host) and checks it against the authoritative file at call time, not a copied pattern; warn by default, deny in strict mode; receipt shows the original correction that created the rule.
4. **The worked example** — the worker-4 trace end to end: briefing → wrong ssh (exit 0) → wrong scp → where each layer catches or misses, honestly including the 1.102.0 miss.
5. **Pattern, generalized** — any "value must come from file X" rule: peer lists, deploy targets, allowed buckets/branches/accounts. Shape: memory names the source, gate verifies membership at action time, receipt proves provenance.
6. **Limits, stated plainly** — dynamic-allowlist check is designed, not shipped (PR #6557); hostname resolution edge cases; what neither layer catches.

