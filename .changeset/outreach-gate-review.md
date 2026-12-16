---
"thumbgate": patch
---

Outreach gate (review of #6425): a +tag can no longer inject Gmail query terms (the raw mailbox is searched only when it is query-safe; an unsafe mailbox fails closed), more than 100 threads is capped to the newest 100 and still blocks until acknowledged instead of throwing with no way out, a flag with no value fails closed, the default-ledger-path test checks exact paths, record requires --thread and --subject, and a ledger contact without messages or commitments arrays is repaired instead of crashing.
