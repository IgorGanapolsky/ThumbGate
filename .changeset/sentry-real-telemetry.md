---
"thumbgate": patch
---

Wire zero-dependency, secret-redacted Sentry error and HTTP transaction telemetry into `src/api/server.js`, include `scripts/sentry-telemetry.js` in the npm package manifest, and fix `.github/workflows/sentry-release.yml` to target `SENTRY_ORG: max-smith-kdp-llc`.
