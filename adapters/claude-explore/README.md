# Claude Explore artifact: Gate Rule Builder

A single-page Claude artifact for ThumbGate pre-action gates: 20 incident rules, a plain-English drafting box (needs Claude access in the viewer; hidden for anonymous link viewers), a live regex tester, a before/after denial demo, and a copyable apply command plus a `gate-check` verify command.

- Live copy: https://claude.ai/artifact/K1ejmq3g3mVHV1L9jeXEqs (shared by link; listed on the `@thumbgate` Explore profile once Anthropic's review clears it)
- Source: `gate-rule-builder.html` in this folder. Publish your own copy by asking Claude to create an artifact from this file, or use "Make your own" on Explore.
- The JSON it prints uses the gate fields in `config/gates/*.json` (`id`, `layer`, `pattern`, `toolNames`, `action`, `severity`, `message`). Wrap it as `{"version":1,"gates":[...]}` and save it as `~/.config/thumbgate/extra-gates.json` to load it as an extra gate.
- The in-page tester is a quick check only. Replay the pattern over your own history with `npx thumbgate rule-preview --pattern "<pattern>"` before relying on it.
- To pass rules between people, use `npx thumbgate share-rules` (git-backed, signed off by a named person).

Not part of the npm package.
