# Concepts brief: MCP Registry publish without npm

Autonomous run. Assumptions are taken from the repository and the Dec 27 coordination note.

- npm publishing is dropped. The MCP Registry workflow still follows successful "Publish to NPM" runs and waits for the package on registry.npmjs.org, so the listing stays at 1.93.0.
- The official registry accepts a remote-only manifest for the same name, io.github.IgorGanapolsky/thumbgate, with remotes streamable-http https://thumbgate.ai/mcp.
- The hosted endpoint answers initialize as thumbgate 1.105.0, and https://thumbgate.ai/health reports 1.105.0.
- GitHub release v1.105.0 is published.
- Follow successful own-main "Publish GitHub tarball" runs, check out that head, keep fork and branch guards and GitHub OIDC.
- Do not publish from the tarball alone. Require the GitHub release and the deployed hosted version.
- Use the exact-name registry API. Same version and same manifest is a no-op. Same version with a different manifest holds. Lookup errors fail closed.
- The hosted remote is advisory hosted MCP. It is not local CLI or hook enforcement.
