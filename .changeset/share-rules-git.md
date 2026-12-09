---
"thumbgate": minor
---

New `thumbgate share-rules` command shares prevention rules through the team's own git repo, with no hosted service. `export --signed-by "Name"` writes one file per rule into `thumbgate-rules/` (pattern, mode, message, reason, a fingerprint per version, who signed it off, and which version it replaced). `import` enforces every valid file on a teammate's machine, and rejects files that were edited after sign-off, are unsigned, carry a secret, or hold an invalid regex. Deleting a file retires the rule on the next import. Idea borrowed from ServiceNow's Craft Sharing Protocol.
