# When a successful command hits the wrong target

A joint engineering note from ThumbGate and Cachly.

A coding agent can remember the right rule and still propose the wrong action. This case separates two controls: memory helps the agent pick the right action, while a pre-action check decides whether the proposed action may proceed.

```mermaid
flowchart LR
  A[Recall the trusted inventory] --> B[Propose an action]
  B --> C[Check the proposed target]
  C --> D[Record the decision]
```

## 1. The failure: a successful response did not verify the target

In Cachly’s sanitized account, the agent was told to use an authoritative inventory before connecting to a worker. Later it guessed the address instead. A different machine answered successfully, so the agent reused the same destination in a subsequent file-transfer attempt. The successful response proved that something answered, not that it was the intended worker. This write-up omits the original transcript, identifiers, addresses and command strings.

## 2. What the ThumbGate replay did and did not catch

In a reported replay, Igor evaluated the two proposed actions with ThumbGate’s gate checker on the 1.102.1 GitHub release. These were hook decisions, not live connections. With fresh state, both proposals were allowed. After one thumbs-down, the original proposal produced a warning; the later transfer proposal did not. After a separate thumbs-down on the transfer, both recorded forms warned. The warnings were advisory, not blocks, and did not establish a general rule about the destination.

A separately written, static allowlist gate denied the out-of-inventory fixtures and allowed the approved fixture in that replay. Because the permitted targets were copied into the rule, the gate needed human updates when inventory changed. That test did not establish uniform coverage across address forms or clients. A proposed inventory-backed check is still a draft design, not shipped behavior.

In this gate-check replay, a denial returned JSON `permissionDecision: "deny"` with exit 0. The Grok Build Desktop (formerly Cursor) shell adapter uses a separate contract: `permission: "deny"` with exit 2. The replay verified the gate decisions, not whether a host prevented execution. It does not establish coverage for other tools or clients.

## 3. Where cross-session memory helps

Cachly’s side of the pattern is to surface the active rule and point the planner at the authoritative inventory before the next proposed action, even in a new session. According to Cachly, learn_from_attempts accepts an ersetzt field that links a new rule to an older topic so smart_recall and hook injections suppress the replaced entry. Retrieval informs planning; it does not certify the eventual tool call. According to Cachly, superseded notes remain readable with a banner so their history can still be audited.

Cachly measured 228 tokens for a thin CLAUDE.md pointer and one UserPromptSubmit injection combined, roughly 90 plus 138. That was one snapshot from a store of 2,069 lessons, under the three-lesson and 600-token hard cap in einblendung.ts. It was not a SessionStart measurement, a per-client benchmark, or a guaranteed saving. The two products were not tested head-to-head for this number.

For a joint acceptance check, replay the same inert fixtures across fresh sessions: an in-policy action, an out-of-policy repeat, a different tool with the same intent, and a changed inventory. Record what rule was retrieved, what decision the hook returned, and whether the host actually stopped the action. Report warnings, denials, misses and safe passes separately. This follow-up has not yet been run.
