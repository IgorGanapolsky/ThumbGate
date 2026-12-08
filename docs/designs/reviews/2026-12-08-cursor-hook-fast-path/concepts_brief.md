# Concepts brief: Cursor hook fast path

Idea: Igor's Mac logged 1,310 fail-open `cursor-mcp-budget` timeouts (6 to 8 Dec). Make Cursor hooks cheap: share the Claude Code hook's one-shot engine options, and answer plain reads and read-only MCP calls from the existing fast path without loading the engine.

Assumptions (answered from the repo, no human present): the fast path's floors (secret, canary, learned-block, protected-text) are the right bar for MCP reads, as for Read and Grep. Lessons are delivered by the prompt hook. Process multiplication (four `thumbgate serve`) is a separate change.

Out of scope: warm daemon, child process for MCP, dashboard timeout banner, any gate pattern change.
