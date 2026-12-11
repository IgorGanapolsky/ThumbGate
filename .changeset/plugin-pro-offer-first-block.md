---
"thumbgate": patch
---

The Pro line now shows on the first real block ThumbGate makes on a machine (at most once every 7 days), instead of waiting for the second. Under the free rule cap it says the check that fired stays free, then what Pro adds and its price. From the Claude Code plugin the checkout link carries `utm_term=claude_code_plugin`, and `/v1/metrics/real` splits `firstBlockCheckoutViews` by that channel from the server-side checkout view, so plugin clicks are counted with no usage ping and no change to telemetry opt-in.
