---
"thumbgate": patch
---

Ten blog and guide pages linked a stylesheet that does not exist (`/style.css`, `/assets/style.css`), so they rendered unstyled on thumbgate.ai. They now use the shared `/learn/learn.css`. A blog link to `/docs/VERIFICATION_EVIDENCE.md` and the compare page's `/public-proof.json` link (both 404) now point to the files on GitHub, and the security questionnaire's build check names `https://thumbgate.ai/health` instead of the retired Railway host.
