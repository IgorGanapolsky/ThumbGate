---
"thumbgate": patch
---

Fix three QA issues reported on `thumbgate.ai`:
1. Clear stale findings in Hook Inspector (`/tools/hook-inspector`) when JSON input is `null`, an array, a primitive, or empty.
2. Route Checkout Session IDs (`cs_live_...`/`cs_test_...`) submitted via `/portal?key=...` into `sessionId` and align billing portal error messages with the License Key / Checkout Session ID identifiers requested by the form.
3. Improve `/whitepaper` interactive diagram tap tolerance (`12px`) and mobile phone readability (horizontal scroll with readable SVG min-width, visible Fit control, full-width docked lightbox info panel).
