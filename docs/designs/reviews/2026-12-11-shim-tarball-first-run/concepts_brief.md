# Concepts brief: first-run hook shim installs from the release channel

Assumptions (answered from the repository, no one to ask):
- npm publishing is suspended, so npm `latest` is frozen at 1.93.0 while the channel-github release carries newer builds (docs/designs/2026-12-10-github-tarball-channel.md).
- The runtime auto-updater already uses the channel as a second source, but only for runtimes new enough to have it; a runtime installed from npm 1.93.0 never will.
- The same integrity check as public/install.sh is acceptable: HTTPS only, SHA-256 in latest.txt must equal the .sha256 file and the downloaded bytes. It is an integrity check, not a signature.
- Any failure falls back to the old npx path, so no install gets worse.
- Out of scope: pricing, billing, auth, telemetry, npm publishing, the daily auto-update branch.
Concepts: one new shell function in the shim, tests with stubbed curl and npm, a real clean-home run.
