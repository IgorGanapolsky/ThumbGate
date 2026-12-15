# ThumbGate for chatbot and assistant builders

Add a check in front of every tool your chatbot or personal assistant can call. A blocked call never runs, your
user's thumbs-down turns into a rule, and the same rule blocks the same mistake next time.

ThumbGate is a local library. Rules and feedback stay on the machine or server that runs it. There is no hosted
service in this path and no mobile package: a mobile app talks to a small HTTP server you run (below).

## Node or web backend

While the npm publisher is suspended, install into your project from the GitHub release channel (use the version in
[`latest.txt`](https://github.com/IgorGanapolsky/ThumbGate/releases/download/channel-github/latest.txt); the SDK is in
the first release cut after it merged):

```bash
npm install https://github.com/IgorGanapolsky/ThumbGate/releases/download/channel-github/thumbgate-<version>.tgz
```

```js
const { createChatbotGuard } = require('thumbgate/adapters/chatbot');

const guard = createChatbotGuard({ onBlock: (b) => console.log('blocked', b.toolName, b.reason) });

// Your tools, any names, any signature (args) => result.
const tools = guard.guardTools({
  send_email: async ({ to, body }) => mailer.send(to, body),
  run_shell: async ({ command }) => exec(command),
});

// In your tool-call loop, call the wrapped function with your args as usual.
// A blocked call returns { blocked: true, reason, message } for the model instead of running.
// Results are cleaned of secrets and instruction-like text before the model sees them.

// When your user taps thumbs up or down in your UI:
guard.feedback('down', {
  context: 'bot emailed the wrong person',
  whatWentWrong: 'sent without asking',
  whatToChange: 'ask before sending email',
});
```

A call whose arguments have a `command` string is checked as a shell command, and one with a `path` and `content`
as a file write. Other tools keep their own name, which your own rules can match. Pass `mapToolCall` to map them
yourself.

## Mobile, browser and other languages: HTTP

Run the server next to your backend:

```js
const { createGuardServer } = require('thumbgate/adapters/chatbot');
createGuardServer({ token: process.env.THUMBGATE_TOKEN }).listen(8787, '127.0.0.1');  // token: 8+ characters
```

A token is always required (the server will not start without one), and `listen` is yours to bind: pass `'127.0.0.1'` as above unless you put it behind a proxy. Endpoints (JSON, `Authorization: Bearer <token>`):

| Method and path | Body | Answer |
| --- | --- | --- |
| `POST /v1/check` | `{ "name": "send_email", "args": {...} }` | `{ "allowed": false, "reason": "..." }` |
| `POST /v1/scrub` | `{ "result": ... }` | `{ "result": ... }` with secrets redacted |
| `POST /v1/feedback` | `{ "signal": "down", "context": "...", "whatWentWrong": "...", "whatToChange": "..." }` | `{ "accepted": true, ... }` |
| `GET /health` | none | `{ "ok": true }` |

From React Native, Swift, Kotlin or a browser, call it with plain `fetch`:

```js
const res = await fetch('https://your-backend.example.com/thumbgate/v1/check', {
  method: 'POST',
  headers: { 'content-type': 'application/json', authorization: `Bearer ${token}` },
  body: JSON.stringify({ name: 'send_email', args: { to, body } }),
});
const { allowed, reason } = await res.json();
```

Keep the token on your backend: proxy the call from the app rather than shipping the token inside it.

## Types

`index.d.ts` ships with the module.
