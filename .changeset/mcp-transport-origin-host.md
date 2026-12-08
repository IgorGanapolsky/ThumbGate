---
"thumbgate": patch
---

The HTTP MCP endpoint now validates the Origin header as the Streamable HTTP spec requires: a present but unlisted Origin gets 403 (listed: the site's own origin, claude.ai, claude.com, chatgpt.com, chat.openai.com, loopback, and THUMBGATE_MCP_ALLOWED_ORIGINS). When the API server is bound to loopback, a foreign Host header also gets 403, which closes DNS rebinding. Requests without an Origin header, which is every non-browser client, are unchanged.
