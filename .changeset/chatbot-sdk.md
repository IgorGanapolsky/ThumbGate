---
"thumbgate": minor
---

New SDK for chatbot and personal-assistant builders (`thumbgate/adapters/chatbot`): `createChatbotGuard` checks each tool call before it runs, redacts secrets in tool results and records your user's thumbs up and down; `createGuardServer` exposes the same over HTTP for mobile and browser apps.
