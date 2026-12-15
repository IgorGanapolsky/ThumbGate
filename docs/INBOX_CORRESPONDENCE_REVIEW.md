# Correspondence history checks

Before sending, retrieve the correspondent's complete relevant inbound and sent history across subjects from the mail provider. Check the latest message, previous commitments, accepted proposals, and existing replies. Hold the message if history is unavailable, truncated, ambiguous, or already answered. Reply to the latest inbound message and avoid repeating an earlier pitch or commitment.

`classifyThreads` in `scripts/thumbgate-inbox-sentinel.js` holds send-eligible threads without fresh provider history evidence. Its `historyEvidenceByThread` entry must come from a trusted provider adapter and contain `complete`, `fingerprint`, `providerReference`, and `verifiedAt`. The fingerprint must match the supplied context. Evidence expires after five minutes. A bounded mailbox scan alone cannot establish completeness.

For prior correspondence, `reviewedContextByThread` must include the current fingerprint, latest inbound ID, `intent` set to `respond_to_latest`, a substantive rationale, and the IDs of all reviewed messages. Immediately before sending, call `evaluatePreSendCheck` with the candidate, its `inReplyToMessageId`, and the review. For reviewed replies, `replyHash` must equal `hashReply(candidate)`. Any change to the reply or history requires a new review. Hold on any blocker.

The current Apple Mail scan is bounded and cannot supply complete provider evidence. The sentinel therefore holds eligible messages by default. The actual agent mail transports must integrate a trusted history adapter and enforce the pre-send check at the send boundary before automated sending can be enabled. The evidence fields are assertions from the caller and provide no independent authentication. Verify provider confirmation before recording a send.
