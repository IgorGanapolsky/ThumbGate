---
"thumbgate": patch
---

The ship gate now blocks Anthropic, OpenAI, Slack, npm and Google API keys and signed JWTs in added lines, the same way it already blocked AWS, Stripe, GitHub and private keys. Idea from Greptile Guard, which checks every PR for leaked secrets.
