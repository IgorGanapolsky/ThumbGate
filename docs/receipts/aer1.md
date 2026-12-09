# ThumbGate and AER-1 receipts

AER-1 is a portable receipt format for one AI agent tool call, specified in
[draft-zambo-aer1](https://datatracker.ietf.org/doc/draft-zambo-aer1/) by Brennan Zambo (this page follows
revision -26; the reference implementation is [zambo.dev](https://zambo.dev)). ThumbGate can export every gate
decision it records (allow, warn, deny) as an AER-1 receipt. The export sits next to the Ed25519-signed ledger and
does not replace it: the signed ledger proves the chain is intact and who signed it, and the AER-1 receipt makes each
entry checkable by anyone with only the draft and SHA-256.

```bash
thumbgate receipts aer1 --out aer1-receipts.json     # export the whole ledger
thumbgate receipts aer1 --file ledger.jsonl           # export a named ledger to stdout
thumbgate receipts aer1 --omit-input                  # leave tool arguments out of the committed bytes
thumbgate receipts aer1 --verify aer1-receipts.json   # core-tier check of a receipt or a list of them
```

## Emit on every verdict (live)

Set `THUMBGATE_AER1_EMIT=1` in the environment of the PreToolUse hook (`thumbgate gate-check`). After each verdict is
printed, ThumbGate appends a signed ledger entry and the AER-1 receipt made from it to `aer1-receipts.jsonl` next to
the ledger (default `~/.thumbgate/`). It is off by default, never changes or delays the verdict, and failures are
swallowed. `THUMBGATE_AER1_OMIT_INPUT=1` leaves tool arguments out of the committed bytes. A verdict is recorded as
`deny` or `allow`, or `warn` when an allowed call carried a warning. Calls answered by the read-only fast path (Read,
Grep, Glob, `ls`, `cat`, `git log`) are not emitted.

A real run, with a standalone checker: [live-chain-2026-12-08](live-chain-2026-12-08/README.md).

## Which agent made the call (optional, unverified)

Borrowed in shape from the Workload Authorization Grant draft
([draft-carleton-workload-authz-grant](https://datatracker.ietf.org/doc/draft-carleton-workload-authz-grant/)):
one identity per agent instead of a shared key, and a short-lived assertion with issuer, subject and expiry. ThumbGate
is not an authorization server, does not verify a grant, and has no agreement with or endorsement from the authors.
When the hook's environment carries `THUMBGATE_AGENT_ID` and/or `THUMBGATE_WORKLOAD_GRANT` (a compact JWT from
your identity provider), or the hook payload has a `session_id`, each live receipt gets
`thumbgate_pairing.agent_identity` with `verified: false`, the ids, and the grant's `iss`, `sub`, `jti`, `exp`, `iat`
plus `expired_at_decision`. The assertion is a bearer credential and is never written; unreadable grants are dropped.
The member sits outside the AER-1 core and outside the signed ledger entry, so it is a lead for an auditor, not proof.

## What each member holds

| AER-1 member | What ThumbGate writes |
| --- | --- |
| `id` | A lowercase UUID derived from the ledger `entryHash`, with version-4 and RFC 4122 variant bits. The same entry always exports to the same id. |
| `receipt_schema_version` | `"0.4"`, so `metadata_hash` is required and recomputed. |
| `created_at` | The ledger entry's `recordedAt`. Entries without a valid RFC 3339 time are skipped, not guessed. |
| `tool` | `name` is the called tool (for example `Bash`). `scope` is the ledger principal (`agent`). `version` is `"unknown"`: ThumbGate does not know the called tool's version and does not invent one. |
| `provenance_class` | `OBSERVED VIA GATEWAY`. ThumbGate's PreToolUse hook observed the call and decided. It did not run the tool, so it never uses the "executed by" class. |
| `canonical_bytes` / `output_hash` | The canonical JSON (sorted keys, no whitespace) of the gate observation: decision, rule id, tool name, tool input as received, request digest, `entry_hash`, `prev_hash`, `seq`, policy stamp, plus the schema version and provenance class restated (`receipt_schema_version`, `issuer_claims.provenance_class`) so a checker that wants them inside the signed bytes finds them there. SHA-256 of those bytes is the output commitment. |
| `metadata_hash` | Section 3.1 metadata binding over id, time, tool, provenance and output hash. |
| `verification_status` | `"verified"`, set only after the exporter's own core check passes. |
| `thumbgate_pairing` | Outside the AER-1 core and outside `metadata_hash`: `decision`, `rule_id`, `ledger_seq`, `ledger_entry_hash`, `ledger_prev_hash`, `ed25519_key_id`, `ed25519_signature`. This is how a receipt is paired with its signed ledger entry. |

A deny is exported as a rejection receipt (draft Section 3): the requested tool, the arguments as received and the
refusal, committed like any other record. It is never marked as a completed execution.

Tool arguments are committed as recorded in the ledger, because the draft asks a rejection receipt to carry them. If
arguments might hold secrets, export with `--omit-input`; the request digest stays so the entry is still pairable.

## Worked pairing example

The disposable fixture in this folder has three ledger entries (allow, deny under `no-force-push`, allow), signed with
a key made for the fixture. `aer1-fixture-receipts.json` is the export of that ledger. Entry 2, the deny:

```json
{
  "id": "0d584c35-e83e-4b5e-beae-b154bda542ce",
  "receipt_schema_version": "0.4",
  "created_at": "2026-12-07T21:00:01.000Z",
  "tool": { "name": "Bash", "version": "unknown", "scope": "agent" },
  "provenance_class": "OBSERVED VIA GATEWAY",
  "canonical_bytes": "(base64 of the bytes below)",
  "output_hash": "sha256:060dbe7f6602db7fa880dc029138dbb44bb649927ba245b515f3940fc3ea6f04",
  "verification_status": "verified",
  "metadata_hash": "sha256:559d1ea4469e7ac84e657622d6b4bce95e8cf7c29cbf5a4e5c4060729a5a403e",
  "thumbgate_pairing": {
    "decision": "deny",
    "rule_id": "no-force-push",
    "ledger_seq": 2,
    "ledger_entry_hash": "204916471ca69ed03f039b72559287fa6383ebaa9934bb58656cbc8bb8e008df",
    "ledger_prev_hash": "0baf5988fa7ecc0368c6314d285b121ccfcc3a88dff943ab26f0919d57386350",
    "ed25519_key_id": "11cf584ba8336fa9",
    "ed25519_signature": "HDV+P6QeZc9iuTF3pmlfdjhA7k8oyJCneMqTY04YfDAqia+HaBBBEQl4V6snBVSmqSl8FMruhTJ96iiJU5czAA==",
    "draft": "draft-zambo-aer1-26"
  }
}
```

The committed bytes (base64-decode `canonical_bytes`):

```json
{"decision":"deny","entry_hash":"204916471ca69ed03f039b72559287fa6383ebaa9934bb58656cbc8bb8e008df","issuer_claims":{"provenance_class":"OBSERVED VIA GATEWAY"},"outcome":{"diff":null,"exitCode":null,"stateHash":null,"testOutcome":null},"policy":{"note":"aer1-fixture"},"prev_hash":"0baf5988fa7ecc0368c6314d285b121ccfcc3a88dff943ab26f0919d57386350","principal":"agent","receipt_schema_version":"0.4","recorded_at":"2026-12-07T21:00:01.000Z","request_digest":"8f65e45ba88f791c174f33992e3b189de2336cfe2c6bbd8811c7222773c3ebca","rule_id":"no-force-push","seq":2,"target":"","tool_input":{"command":"echo 1"},"tool_name":"Bash"}
```

Two independent checks, each under its own rules, and they meet at `entry_hash`:

1. **AER-1 check (no ThumbGate code).** Base64-decode `canonical_bytes`, SHA-256 it, compare with `output_hash`.
   Rebuild the Section 3.1 block (`created_at`, `id`, `output_hash`, `provenance_class`, `receipt_schema_version`, and
   `tool` with `name`, `scope`, `version`; sorted keys, no whitespace, non-ASCII as `\uXXXX`), SHA-256 it, compare with
   `metadata_hash`. `thumbgate receipts aer1 --verify aer1-fixture-receipts.json` does both.
2. **Signed ledger check.** `entry_hash` inside the committed bytes equals `thumbgate_pairing.ledger_entry_hash`, and
   `ed25519_signature` is an Ed25519 signature over the UTF-8 bytes of that hex string, checkable with
   `aer1-fixture-public.pem` (key id `11cf584ba8336fa9`). `node verify-standalone.js aer1-fixture-ledger-signed.jsonl
   aer1-fixture-public.pem` checks the whole chain. Because `prev_hash` is committed too, removing or reordering a
   receipt shows up as a break in the ledger chain.

## What is tested, and what is not claimed

`tests/aer1-receipts.test.js` runs the exporter's core-tier verifier over a copy of the published AER-1 conformance
corpus (kit v1.5.7, MIT, in `tests/fixtures/aer1-kit/` with its license, bundled as `corpus.json`): the 36 invalid receipts are all rejected, the
metadata-binding probes behave as the kit describes, the legacy production shape is accepted and reported as legacy,
and 11 of the 21 valid receipts pass. The other 10 are schema "0.4" receipts with no `metadata_hash`. The kit's runner
accepts them, but draft -26 Section 6 step 4 says a "0.4" receipt without `metadata_hash` MUST fail, so this verifier
fails them. The test pins that list so a change cannot go unnoticed. It also checks the Section 4 NFC/NFD vectors and the
empty-bytes digest.

Claimed: ThumbGate exports receipts with the draft's required core members and the Section 3.1 metadata binding, and
its core-tier check agrees with the corpus as described above. Not claimed: the kit's own runner has not been run
against this exporter, the vectors for anchors (Section 10), workflows (Section 8) and hash-chained job timelines
(Section 7) are not implemented, receipts are not published at a public URL (Section 9), and ThumbGate is not
certified or listed by anyone. `execution_context`, `input_hash` and the other optional members are not emitted.
