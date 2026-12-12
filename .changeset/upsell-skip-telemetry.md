---
"thumbgate": patch
---

Telemetry: when the upgrade line was due but could not be shown (the hook's full check failed and the hard-block floor answered, the state folder could not be written, or the deny had no gate id), opted-in installs now send `first_block_upsell_skipped` with the reason, and `/v1/metrics/real` reports `upsellSkippedInstalls` and `upsellSkippedByReason`. Nothing new is shown to anyone.
