# Live AER-1 chain, 2026-12-09

Five real tool calls went through the real `thumbgate gate-check` PreToolUse hook (the same command Claude Code runs)
in an isolated directory, with a key generated for this run and the AER-1 emitter on. Each verdict became a signed
ledger entry and an AER-1 receipt (draft-zambo-aer1-26, schema 0.4). This chain is from the patched emitter: the committed bytes restate `receipt_schema_version` and `issuer_claims.provenance_class`, so it also passes checkers that require both inside the signed bytes.

| # | Tool call | Hook verdict | Rule |
| --- | --- | --- | --- |
| 1 | `echo hello` | allow | none |
| 2 | `git status --short` | allow | none |
| 3 | a force push to main | deny | `force-push` |
| 4 | a recursive delete of the filesystem root | deny | `rm-rf-home-or-root` |
| 5 | `npm test` | allow | none |

Files:

* `decisions.json`: the calls and exactly what the hook printed for each, and the key id.
* `aer1-receipts.json`: the five AER-1 receipts, in order.
* `ledger-signed.jsonl`: the Ed25519-signed hash-chained ledger they were made from.
* `public-key.pem`: the public key (the private key was deleted after the run).

## Check it

No ThumbGate code and no network, Node's `crypto` only:

```bash
node ../verify-aer1-standalone.js aer1-receipts.json ledger-signed.jsonl public-key.pem
```

For each receipt it checks the output commitment (`sha256` of the decoded `canonical_bytes`), the Section 3.1
`metadata_hash`, and the pairing to the ledger: the entry hash inside the committed bytes, recomputed from the ledger
entry, the Ed25519 signature over it, the decision, rule and sequence number, and the ledger's `prevHash` chain.
`thumbgate receipts aer1 --verify aer1-receipts.json` runs the core-tier AER-1 check from the exporter's own code.

Run your own corpus checker over `aer1-receipts.json` the same way as any other AER-1 receipt list. Make a fresh chain
from the live hook with `node scripts/aer1-live-chain.js <out-dir>`; ids, timestamps and the key differ every time.

## What this does not show

Receipts are not anchored (Section 10) or served at a public URL (Section 9), the tool never ran for the two denies
(they are rejection receipts), and only calls that reach the full gate check are emitted: read-only calls answered by
the hook's fast path (Read, Grep, Glob, `ls`, `cat`, `git log`) are not.
