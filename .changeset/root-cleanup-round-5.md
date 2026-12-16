---
"thumbgate": patch
---

Repository root, round 5: `openapi/` moved to `config/openapi/`, `conformance/` to `config/conformance/`, `specs/` into `docs/specs/`, and the `/leash-beta` page to `src/api/static/`. The CLI, hosted API, desktop extension build, Docker image and ship-policy contract paths read the new locations; `/openapi.json`, `/openapi.yaml` and `/leash-beta` answer as before, and the npm package keeps the same 853 files. New page `docs/REPOSITORY_LAYOUT.md` explains every remaining root entry, and `tests/root-entries.test.js` keeps it in sync.
