---
"thumbgate": minor
---

New warn-only check `cloud-metadata-ssrf`: a Bash network command or fetch tool that reaches cloud instance metadata (169.254.169.254, ECS/EKS credential endpoints, metadata.google.internal, fd00:ec2::254, Alibaba, Azure WireServer), any link-local address, an IP written in a disguised form (2852039166, 0xa9fea9fe, ::ffff:a9fe:a9fe), or a DNS-rebinding name now gets a warning naming the decoded address. Ideas taken from Perplexity's write-up of an autonomous AI attacker. Block it with `THUMBGATE_HARD_BLOCK_GATES=cloud-metadata-ssrf`; turn it off with `THUMBGATE_METADATA_CHECK=0`.
