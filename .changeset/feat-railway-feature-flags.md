---
"thumbgate": minor
---

Wire zero-dependency Railway Feature Flags (Signals) runtime evaluation into the hosted server (`GET /v1/flags`, informational `checks.featureFlags` on `GET /health`, dynamic `metrics.real_swr_ttl_ms` SWR control, and instant `pricing.kling_annual_cards` + `launch.promo_banner` flags on `/pricing`).
