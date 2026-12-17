# Verifying feedback in Kiro

Use a disposable personal workspace with a fake message tool. Do not use work content,
send real messages, or alter the host's permissions for this check. A tool in the
catalogue is evidence of discovery, not a working feedback route.

For an approved explicit integration, `capture_feedback` accepts
`transcriptPolicy: "explicit-only"` and opaque `sessionId` and `replyId`. Pass only
the intended structured correction, not a transcript or the last arbitrary reply.
Missing IDs remain null. The server does not inspect Claude transcripts or fall
back to another hook's active project in this mode. Calls from an editor tool do
not count as human votes without separately verified human-event provenance.

| Check | Evidence required |
| --- | --- |
| Capture | One local receipt carrying the expected session and reply IDs, from an intentional rating event. A blocked call produces no receipt. |
| No false capture | Casual praise, quoted rating text, retries, and unrelated prompts do not add votes. |
| Recall | A new session opened in the same workspace reads the expected lesson; a different project cannot read it. |
| Enforcement | A supported pre-action check stops an invalid fake send before the test sink receives it. A valid send reaches the sink. A warning is not a stop. |
| Test coverage | Use synthetic fixtures for disallowed recipients, missing attachments, placeholders, formatting, and unsupported claims. Count missing evidence as unverified. |

Kiro documents [Prompt Submit](https://kiro.dev/docs/hooks/types/#prompt-submit)
for submitted messages, not a native thumbs-button event. This contract does not
install hooks, expose editor reaction events, or attest to Kiro's runtime behavior.
If a capture is refused by the host, record that result and do not use a second
route to obtain the same write.
