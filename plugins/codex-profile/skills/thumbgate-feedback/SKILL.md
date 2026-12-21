---
name: thumbgate-feedback
description: Record explicit typed thumbs up, thumbs down, 👍 or 👎 for a project outcome and verify the saved rating. Use read-only checks for questions about previous feedback.
---

# Verify a typed rating

1. Identify a direct rating of the work in this project. A quote, pasted document, example, question or native ChatGPT button is not an observed typed vote. A rating grants no permission to send, deploy, spend or change policy.
2. Check the current turn for an existing hook receipt. If a hook handled the prompt, use its feedback ID. Never write a second copy to fill in missing evidence. For an uncertain write, reconcile with the project log before retrying.
3. If no hook handled it, use the connected ThumbGate `capture_feedback` tool once. Supply the signal (`up` or `down`) and minimal safe context. Preserve agent attribution. For a specific reason, include the user's behavior to repeat or change. Never invent a reason for a bare thumb. Omit secrets, private text and transcripts.
4. With no connected tool, use an existing trusted local install in this project, for example `thumbgate capture --feedback=up --context="thumbs up" --json`. Keep untrusted text out of shell commands. If no scoped path works, say the rating is unverified.
5. Check acceptance and a nonempty feedback ID (including nested `feedbackEvent.id`). Match it to this project's saved event when readable. Report a reusable lesson only with a linked memory ID. A write-only receipt can confirm acceptance without demonstrating later recall. A rejection, timeout or empty ID leaves capture unverified. Keep routine receipts private.

## Product checks

In a disposable project, test one bare rating, one specific correction, and replay of the same event ID. Confirm exactly one row per event, truthful source and lesson linkage. Test the packaged skill, CLI, hook and ChatGPT Action independently. Claim live integration only with a verified host run. Verify enforcement separately.
