# Concepts brief: deny whole-database drops and Windows rd /s on a root or home

Assumptions (no one to ask; answered from the repository, Linear AGENT-3842 and Igor's 2026-12-01 rule):
- Hard-block only catastrophic commands by default; everything else warns.
- DROP DATABASE and DROP SCHEMA in a SQL client are as catastrophic as the already-blocked DROP TABLE on a non-test table.
- rd /s or rmdir /s on a drive root or home is the Windows equivalent of the blocked rm -rf ~; on an ordinary project folder it only warns, like rm -rf ./src.
- Names containing test, tmp, temp or staging stay allowed, as for DROP TABLE.
- The existing escape hatch (thumbgate unblock) is unchanged; the two new block ids are also in the unconditional floor, like db-drop-table-production, so they cannot be unblocked by the agent.
- Out of scope: pricing, billing, auth, telemetry, publishing to npm.
Concepts: three declarative gates, three id lists in the engine, one taxonomy mapping, corpus tests.
