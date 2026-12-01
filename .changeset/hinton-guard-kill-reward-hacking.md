---
"thumbgate": minor
---

Close two gaps an agent could use to get around its goal (ideas from Geoffrey Hinton's lecture "Are we Creating Alien Beings?"):

- Switching the guard off is now a hard block by every route, not only `kill`/`pkill`: `npm|pnpm|yarn|bun uninstall thumbgate`, deleting, moving or `chmod -x` on `~/.thumbgate/runtime`, `launchctl unload` / `systemctl stop` of a ThumbGate service, and `claude config set disableAllHooks`. Installing, updating and reading ThumbGate stay allowed.
- Faking a green run now warns (never blocks by default) and is counted: swapping a real assertion for one that is always true, rewriting a test file with fewer assertions, deleting test files or the test directory, `--no-verify`, `--passWithNoTests`, and hand-editing eval sets, golden files or snapshots.
