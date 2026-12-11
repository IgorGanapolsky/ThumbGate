---
review: adversarial
reviewer: egm-design
doc: docs/designs/2026-12-11-shim-tarball-first-run.md
doc_sha256: f547d8b0eeb3e73f4e795b3f4ffe7546ce3a95c9762c45fe0e4a68830e7ce7b1
reviewer_run: affa528f81f653cd4
verdict: GO
blockers: 0
---

# Adversarial design review (round 3, revision 3 of the doc)

History. Round 1 (run a7b08f3a8f565cd11) was NO-GO with three Blockers: an environment variable could redirect the download host; the shim deleted and replaced an existing runtime directory racily; and a broken runtime could be cached permanently. Round 2 (run ad921c3d9e3f9f681) was NO-GO with two Blockers: a losing hook deleted the winner's lock, and `mv` into an existing directory nested the install and poisoned later installs; it also found that `\.` was lost in the JS template literal. All were fixed (fixed host, flag-owned lock, wait for the installer, rename onto an absent path, native-module check, `[.]` regex) and covered by stub tests.

Round 3 read the doc, the shim, `channel-update.js`, `install.sh` and the tests. No Blockers. Verdict: GO. Findings and resolution:

- Major 1: a hook killed mid-install could retry the long install on every call. Resolved: the pause stamp is written before the attempt and cleared on success; doc states SIGKILL leaves the lock up to 10 minutes.
- Major 2: "no worse than today" is false on slow networks. Resolved: Goals reworded; the failing attempt can take minutes, limited by the 60 minute stamp.
- Major 3: a valid runtime could exist while a hook still ran npx (late arrival, expired lock). Resolved: after taking the lock and after a failed install the shim adopts an executable runtime. The stale-lock check-then-act race and the lack of a lock ownership token are accepted (a flag only; a live installer past 10 minutes on macOS is the case).
- Major 4: the doc overstated environment redirection. Resolved: reworded to say only the URL host is fixed; proxy, CA and registry variables are called out as accepted.
- Nits: untested trap, opt-out and missing-tool paths; "every command" overstated (reworded); pre-release floor made NaN (suffix now stripped); small TOCTOU before `mv` fails safe; a signal between `mkdir` and the traps leaks the lock for 10 minutes. Accepted or fixed as noted.

Blockers: none. Verdict: GO
