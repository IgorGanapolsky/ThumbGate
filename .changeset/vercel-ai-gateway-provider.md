---
"thumbgate": patch
---

Add first-class Vercel AI Gateway (`AI_GATEWAY_API_KEY` -> `https://ai-gateway.vercel.sh/v1`) provider support to `thumbgate rule-audit` and `thumbgate nemotron`, defaulting to `nvidia/nemotron-3.5-lightning-free` or any custom/virtual model (`THUMBGATE_AI_GATEWAY_MODEL`, e.g. `vmc/thumbgate-ops`).
