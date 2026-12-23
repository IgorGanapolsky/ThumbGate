---
"thumbgate": patch
---

Stop `detectInterpreterExfil` from flagging strictly loopback (`localhost` / `127.0.0.1` / `0.0.0.0` / `[::1]`) inline Python/Node smoke checks as remote secret exfiltration while continuing to block dynamic URLs, `localhost.evil.example`, `localhost@evil.example`, mixed local+remote calls, and raw `socket.connect`.
