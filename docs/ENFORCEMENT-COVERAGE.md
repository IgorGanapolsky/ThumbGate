This page is the single source of truth for enforcement levels. If any other page disagrees, this page wins.

# Enforcement coverage

ThumbGate is an open-source, local-first policy and observability layer. It evaluates a proposed tool call in an agent pre-action hook and can allow, warn or deny. It remembers thumbs-down feedback so a repeat of that mistake gets flagged before it runs.

## Enforcement levels

| Host | Enforcement level | Hook or scope | Notes |
|---|---|---|---|
| claude-code | hard | pre-tool-use | |
| codex | hard | pre-tool-use | |
| gemini | hard | pre-tool-use | |
| forge | hard | pre-tool-use | |
| cursor | hard for shell only; advisory for file edits and MCP | | Its shell hook fails open on error. |
| cline | advisory | | |
| opencode | advisory | | |
| amp | feedback capture only | | |

## What this does not mean

ThumbGate is not a sandbox, not a firewall, not a containment boundary. It does not block every call. A deny means the proposed call was evaluated against policy and denied at that point; it is not a statement that the action is safe, contained, or that nothing else can reach the same resource.

## Known blind spots

Advisory hosts can be ignored by the agent. The Cursor shell hook fails open on error, meaning a hook error results in the call proceeding. Feedback capture only means no enforcement at all. A pre-action hook sees the proposed call, not what the call would touch at runtime. Any tool surface that skips the hook is outside coverage.

## Why a verdict is not a probability

An allow/warn/deny verdict describes what the gate decided about a proposed call, and is not a prediction that the action is safe or unsafe.
