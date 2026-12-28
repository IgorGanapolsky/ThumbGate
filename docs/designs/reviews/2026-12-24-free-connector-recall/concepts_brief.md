# Concepts brief: free recall on the hosted connector

Assumptions (nobody to ask; answered from repo and project notes, Dec 24 2026):
- Igor/coordinator decision (Dec 24, 5:54 PM ET): free accounts get 3 recalls a day on the hosted connector, read-only, own lessons only. Prices and other plan limits do not change. Pro stays unchanged.
- Why: a free ChatGPT or Claude connector user can save 2 thumbs a day but cannot ask for them back by topic (recall and search_lessons are Pro-only). OpenAI's plugin rules do not allow promoting upgrades or linking to checkout inside the plugin, so the free path must be useful by itself.
- Today a free account can read a summary of recent feedback (feedback_summary, last 20 by default). This was read from code (adapters/mcp/server-stdio.js case feedback_summary) and is checked by a test in this change, not from a live free account.
- Only `recall` is added. `search_lessons`, `retrieve_lessons` and `prevention_rules` stay Pro-only.
- Limit message on the connector drops the pricing link: /pricing has checkout buttons, which OpenAI's plugin rules forbid linking to from a plugin. The CLI `thumbgate connect` line keeps its link.
- Public claims that say recall is Pro-only must change in the same PR.
- Out of scope: new limits for Pro, key minting, the reviewer key (PR 6944), local (non-connector) free tier, which keeps recall at 0.

Terms: "free account" = a caller whose plan is free (free install key, or signed-in email with no paid key). "Recall" = the `recall` MCP tool.
