---
"thumbgate": minor
---
New `contact_check` MCP tool: an assistant with no hook in front of it (Claude Desktop, other chat apps) can ask ThumbGate, before it emails or messages a person, whether do-not-contact, another assistant already writing to them, an unseen reply, an open promise or an unread history argues against sending. It only reads, returns "stop", "advice" or "no_findings", and cannot block a send by itself; enforcement stays with the hook on hosts that have one.
