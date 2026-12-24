---
"thumbgate": patch
---

Hosted connector sign-in: a refresh whose response is lost in transit no longer signs the user out. A retry of the spent refresh token within 60 seconds returns the same new pair, a bad scope or resource no longer burns a healthy refresh token, and late reuse is logged (revoking on it stays off).
