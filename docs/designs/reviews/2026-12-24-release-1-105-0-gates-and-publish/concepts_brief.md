# Concepts brief: gate and publish changes in 1.105.0

Written after the code. Three small fixes were added to the 1.105.0 release branch (PR #6893) one at a time. Together they pass the 20-line limit for protected files, so they need one design. Nobody was available to answer questions; the assumptions are below.

- **Idea 1: an agent must not switch its own guard off.** Two ThumbGate commands were missed by every agent's gate, and the Kiro and Pax gates never ran the security baseline at all.
- **Idea 2: undo #6871.** It made Kiro's self-protection smarter about read-only commands and opened ways to delete the hooks file. Go back to the shipped 1.104.1 rule.
- **Idea 3: never publish an extension that cannot start.** The VS Code extension now starts the GitHub build with its own version number, so that build must exist first.

Assumptions: Pax and Kiro have no approval prompt a hook can raise. A false block on a read-only Kiro command costs less than a removed guard. The GitHub build of a version normally appears within 45 minutes of the merge.

Rejected early: holding all three for 1.106.0. The release is what people on 1.104.x are waiting for, and idea 3 is needed by a change already in it.
