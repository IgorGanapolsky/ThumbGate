---
"thumbgate": minor
---

Cursor's A+ fixes. A push to main, master or develop is blocked by default (explicit refspec or a bare push from that branch); an owner who allows direct pushes runs `thumbgate unblock protected-branch-push`. Commands wrapped in `sh -c`, `eval`, `python -c` or `node -e` are judged by what they run, so a wrapped `rm -rf ~` (including `shutil.rmtree(Path.home())` and `fs.rmSync(os.homedir())`) is denied like the plain one. Read-only cloud commands such as `aws iam get-policy` are no longer flagged as permission changes. The review-threads gate now checks only a push or PR step (merge, create, ready, review), instead of warning on every read and search after a commit.
