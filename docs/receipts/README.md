# Signed receipt fixture (AER-1 pairing)

A disposable three-record action-receipt ledger, signed with a key generated for this fixture, so anyone can check it
without ThumbGate code. Made on 2026-12-07 with ThumbGate 1.85.0: `thumbgate receipts keygen`, then three
`recordReceipt` calls (allow, deny under `no-force-push`, allow).

*   `aer1-fixture-ledger-signed.jsonl`: the ledger.
*   `aer1-fixture-public.pem`: the Ed25519 public key. Key id (first 16 hex of SHA-256 over the SPKI DER):
    `11cf584ba8336fa9`. Head (seq 3 `entryHash`): `0b16af48178606e0dc6253deb4fa0b2c96504e454da4958e2b9d47938dc064f0`.
*   `verify-standalone.js`: Node `crypto` only. `node verify-standalone.js aer1-fixture-ledger-signed.jsonl aer1-fixture-public.pem`.

Construction: `entryHash` is the SHA-256 hex of the canonical JSON of the record without `entryHash`,
`ed25519Signature` and `mlDsaSignature` (object keys sorted recursively, `undefined` dropped, no whitespace). `prevHash`
is the previous `entryHash`, `GENESIS` for the first record. `ed25519Signature` is base64 Ed25519 over the UTF-8 bytes
of the `entryHash` hex string. The record's `signature` field is a shared-secret HMAC and stays `null`: a stranger
cannot verify it.

The key proves the chain is intact and that the holder of this key signed it. It names ThumbGate only because this
file lives in the ThumbGate repository.

## AER-1 export

`thumbgate receipts aer1` turns each ledger entry into an AER-1 receipt that pairs with its signed entry. See
[aer1.md](aer1.md); `aer1-fixture-receipts.json` is the export of this fixture ledger.
