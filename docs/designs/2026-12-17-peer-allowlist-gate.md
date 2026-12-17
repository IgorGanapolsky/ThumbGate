# Peer-list allowlist check for ssh, scp and rsync targets

Status: draft, not yet design-reviewed. No gate code changes in this PR.

## Problem

Cachly (an agent-memory product) shared a real failure on 2026-12-16. An agent needed a server's private address. It guessed the address from the host name (server 4 became `.4`), scanned the subnet and connected to whatever answered, which was a different machine. A stored lesson naming the right source (the peer list) existed and was shown in the session briefing. A later session still used the wrong address.

The question: can the released build (1.102.0) enforce "an ssh, scp or rsync target must be in the peer list"?

What the released build does today (tested on a fresh install of 1.102.0 from `thumbgate.ai/install.sh`, in a scratch home):

| Step | Command run through `thumbgate gate-check` | Result |
| --- | --- | --- |
| Baseline | `ssh deploy@10.0.0.4 uptime` | allowed (`{}`) |
| After `thumbgate capture --feedback=down` naming the peer-list rule | `ssh deploy@10.0.0.4 uptime` | warn only (auto-promoted exact-command gate, exit 0) |
| Same state | `scp build.tgz deploy@10.0.0.4:/srv` | allowed |
| Same state | `ssh deploy@10.0.0.9 uptime`, `rsync -a ./out deploy@10.0.0.9:/srv` | allowed |
| Same state | `thumbgate brief "ssh to server 4"` | shows the lesson text (briefing only) |
| Hand-written `~/.config/thumbgate/extra-gates.json` regex with the peer IPs written into the pattern | non-peer ssh or scp | blocked; peer targets allowed |

So: one thumbs-down is not enough, because the learned check matches the exact command text and only warns. The lesson reaches the agent as briefing text, not as a check. A regex gate can express the rule, but only with the peer addresses copied into the pattern, so it goes stale when the peer list changes. The rule "target must be in the authoritative list" cannot be stated against the file itself.

## Plan

Add one new, opt-in gate condition: an allowlist read from a file at check time.

- A gate may carry `allowlist: { file, kind: "ssh-target" }`. The gate matches a Bash command whose first word is `ssh`, `scp`, `sftp` or `rsync` and extracts every remote target (`user@host`, `host:path`, a bare host, `-J` jump hosts, `-o HostName=`).
- Each target host is compared with the entries of the file (one host or IP per line, `#` comments, CIDR allowed). A target not in the file makes the gate fire. If the file is missing or unreadable the gate fires with a message saying so (fail closed for this opt-in gate only).
- Hostnames listed in the file also pass. A hostname not listed fires, because it can resolve to anything.
- Action defaults to `block` with the existing `thumbgate unblock <gate> --reason ... --ttl 1h` escape.
- A lesson can opt in: `thumbgate capture --feedback=down ... --enforce-allowlist=<file>` writes such a gate to the person's learned gates, so one thumbs-down can enforce, not only appear in the brief.

Out of scope: DNS resolution, reading `~/.ssh/config` aliases, anything that opens a network connection.

## Alternatives

1. Keep regex-only gates and document the extra-gates recipe. Zero engine change, but the peer list is duplicated in the pattern and goes stale. Rejected as the end state, kept as the documented workaround.
2. Make every learned lesson generalise from its text to a pattern automatically. Too broad: it raises false blocks on routine work and cannot know which part of a command is the variable.
3. Resolve targets over DNS or scan `~/.ssh/config`. Adds network I/O and non-determinism in a PreToolUse hook. Rejected.

## Files

- `scripts/gates-engine.js` (matching and the allowlist condition)
- `scripts/gate-allowlist.js` (new: target extraction and file loading)
- `scripts/lesson-to-check.js` (the `--enforce-allowlist` capture option)
- `tests/gate-allowlist.test.js` (new)
- `docs/designs/2026-12-17-peer-allowlist-gate.md` (this note)

## Detailed Implementation Plan

1. `gate-allowlist.js` exports `extractRemoteTargets(command)` and `loadAllowlist(file)` as pure functions, with no network access.
2. `matchGate` calls them only for a gate that has an `allowlist` field, so no existing gate changes behavior.
3. Tests, each run through the real gate engine: peer target allowed; non-peer ssh, scp, rsync and sftp blocked; `-J` jump host not in file blocked; hostname not in file blocked; CIDR entry allows an address inside it; missing file fails closed with a readable message; comment and blank lines ignored; command without a remote target (`ssh -V`) allowed; two targets where one is not listed blocked.
4. This is a change to gate logic, so before any code lands it needs the Elephant-Goldfish review (`.claude/skills/design-review/SKILL.md`): three fresh reviews and a GO stamp. This PR carries the note only.
