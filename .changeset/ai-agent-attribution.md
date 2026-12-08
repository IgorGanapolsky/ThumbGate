---
"thumbgate": patch
---

AI-assistant attribution: thumbgate.ai now detects visits that start from ChatGPT, Perplexity, Claude, Gemini and similar answers (referrer or utm_source), fires ai_agent_click, view_pricing and click_pro_cta, remembers the first AI touch for 30 days when the visitor accepts analytics, asks an optional one-tap "how did you hear" after purchase, and sends a server-side GA4 purchase when THUMBGATE_GA_API_SECRET is set. /v1/metrics/real reports an AI funnel as a floor (confirmed) and a ceiling (self-reported). GPC, DNT and THUMBGATE_NO_TELEMETRY are respected.
