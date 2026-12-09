---
"thumbgate": patch
---

Add the known-footguns rule pack: extra deny gates for `+refspec` force pushes, `aws s3 sync --delete`, destructive aws-cli resource deletes, `terraform apply -auto-approve` and migration wipes, each proven by tests/rule-packs.test.js.
