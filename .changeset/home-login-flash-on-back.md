---
"thumbgate": patch
---

Homepage: stop the "Log in" button flashing when a signed-in visitor comes back from the dashboard with Back. The nav now paints the last confirmed signed-in state at once and re-checks the session in the background, including on back-forward cache restores.
