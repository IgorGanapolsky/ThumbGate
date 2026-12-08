# Concepts brief: Cursor hook fast path

Idea: Igor's Mac logged 1,348 fail-open cursor-mcp-budget timeouts (6 to 8 Dec), 88% on browseros run, act, grep, wait, tabs (not reads). Share the Claude Code hook one-shot engine options with Cursor hooks, raise the MCP budget to 5 s, and let plain shell reads in Cursor use the existing fast path. A name-based MCP read fast path was reviewed and dropped.

Assumptions (answered from the repo, no human present): the fast path's floors (secret, canary, learned-block, protected-text) are the right bar for MCP reads, as for Read and Grep. Lessons are delivered by the prompt hook. Process multiplication (four `thumbgate serve`) is a separate change.

Out of scope: warm daemon, child process for MCP, dashboard timeout banner, any gate pattern change.
