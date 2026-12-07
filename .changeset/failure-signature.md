---
"thumbgate": minor
---

Learn from commands that keep failing, with no thumbs needed. `scripts/failure-signature.js` gives a shell command a stable signature (wrappers unwrapped, chains split, directories, numbers and hashes dropped, inline code fingerprinted, generic and diagnostic commands flagged) and `invokesProgram()` matches the program a command runs, so `cat ./deploy.sh` no longer looks like `bash ./deploy.sh`. `scripts/observed-failure-learner.js` counts failures across sessions and, after 3 failures in 2 sessions, adds a reminder beside the error the next time the same command fails (advice only, never a block by default). A gate heals after 3 successes, retires once taught, demotes when it is fought or overridden with `# thumbgate:proceed`, and expires after 60 days. `THUMBGATE_OBSERVED_FAILURES=off` turns it off.
