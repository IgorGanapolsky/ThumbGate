---
"thumbgate": patch
---
Freehand and the Claude Agent SDK now apply the same security baseline as the other agents, so a hold cannot be released or switched off from those agents. Pax code mode checks the shell commands written inside a snippet, and Pax and Kiro self-protection reads a changing command written with its full path (`/bin/rm`). On Freehand this means some calls are now blocked that were allowed before.
