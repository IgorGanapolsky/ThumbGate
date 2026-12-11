---
"thumbgate": minor
---

Three new warn-first gates for command classes nothing covered: `iac-teardown` (cdk, pulumi, sam, serverless, cloudformation delete-stack), `aws-destructive` (terminate instances, delete databases, tables, roles, keys, buckets) and `reverse-shell`. They warn by default; set `THUMBGATE_HARD_BLOCK_GATES` to make one a hard block. The patterns read the command text only.
