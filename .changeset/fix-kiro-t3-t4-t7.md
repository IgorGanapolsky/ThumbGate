---
"thumbgate": patch
---

Fix Kiro false positives and uninstall scoping (AGENT-5267 T3, T4, T7): allow `ping` to local gateway IPs read from `route`/`ip route`/`arp`/`netstat -r`/`networksetup`/`ipconfig`/`scutil` while keeping DNS exfiltration blocked with an actionable alternative; stop inert read-only commands and safe `thumbgate` CLI invocations from auto-promoting into gates; and add `thumbgate uninstall --agent <name>` scoped removal while preserving personal `com.iganapolsky.thumbgate.*` LaunchAgent routines unless `--include-routines` is passed.
