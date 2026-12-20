# ThumbGate + Claude Cookbook (offline demo)

Replays recorded Claude tool-use turns through ThumbGate's Claude Agent SDK hooks, shows which calls
are stopped before the tool runs, then reviews ThumbGate's hash-chained audit trail. No API key, no
network, no paid calls, and no command in `scenarios.json` is executed.

~~~bash
node examples/claude-cookbook/run.js
node examples/claude-cookbook/run.js --json
node --test tests/claude-cookbook-examples.test.js
~~~

Recipes and the Messages API wiring: [docs/claude-cookbook.md](../../docs/claude-cookbook.md).
