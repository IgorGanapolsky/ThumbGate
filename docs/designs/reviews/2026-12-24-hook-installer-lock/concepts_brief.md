# Brief: a lock for the hook's first install that does not depend on mkdir

Written without a person to interview, from the repository, two test runs and the request to fix it.

- Problem seen: `tests/install-shim.test.js`, "two hooks starting together install once", failed in a CI run on Ubuntu 26.04 with two installs.
- Cause proven on that system: `mkdir` (uutils coreutils 0.10.0) reported success to both of two callers in 802 of 3,000 tries. GNU `mkdir` on the same machine: 0 of 3,000.
- Must hold: one installer at a time on Linux, macOS (bash 3.2) and WSL; a hook killed while it holds the lock must not block later hooks for longer than today (10 minutes); a folder left by an older hook must still be respected and must still expire.
- Must not change: the download address, the hash checks, the wait time, the 60 minute pause after a failed try, or what a hook does when it cannot install.
- Assumption: the hook already needs bash, `find` and `node`, so nothing new may be required.
- Ideas looked at: a file opened with bash's noclobber option, an owner file inside the folder, `ln`, `flock`, a lock taken in `node`.
