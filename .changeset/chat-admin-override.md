---
"thumbgate": minor
---

Admin override by chat. Tell the agent in plain words, for example "admin override, go ahead", "override <gate> for 2h: <reason>" or "unblock it", and the prompt hook records an audited, time-boxed override for the gate that just blocked (or the one you name). The agent retries and the call passes: no clicks, no terminal. Only your own typed message counts (Claude Code's real prompt payload); an agent cannot mint one from its output, and the grant stores are now protected from agent writes. Catastrophic commands, secrets and ThumbGate's own protection stay hard blocks. The block hint now tells the agent that the person can just say it in chat.
