# Owner order channel: how the owner's "release it" order reaches ThumbGate without the agent forging it

Status: proposal, no code. Nothing here loosens `tg-sec-agent-self-unblock`.

## Problem

On 23 Dec 2026 a field report described this sequence. The owner thumbed a reply down, a hold landed on an unrelated
command, and the owner typed "do an admin override and remove that hold". The agent ran `thumbgate holds release` and
`thumbgate unblock ... --reason="<the owner's words>"`. Both were refused by `tg-sec-agent-self-unblock`, so the owner
had to type the command himself. The report asks the CLI to honour a `--reason` that quotes the owner.

That request cannot be accepted as written. `--reason` is a string the agent writes. Any agent that wants out of a
hold can write "Igor said: do an admin override" into it, so honouring it is the same as letting the agent release its
own holds. The self-unblock gate exists to stop exactly that.

## What is true today

- The agent's shell is not the owner's voice. The owner's voice is the prompt the harness delivers to the
  `UserPromptSubmit` hook (`hook-auto-capture`). An agent cannot write into that prompt.
- `scripts/person-approval.js` already turns a chat sentence such as "admin override, go ahead" into a time-boxed
  grant, and `scripts/send-gate.js` releases holds on "go ahead" or "fix it".
- The 23 Dec failure was that "do an admin override and remove that hold" was not one of the recognised sentences, so
  the order never reached the hook's release path. Pull request 6842 adds that wording with negation handling.

## Plan

The owner order channel is the prompt hook, never a CLI argument.

1. **No CLI route.** `holds release`, `unblock` and the other commands in `tg-sec-agent-self-unblock` stay refused to
   an agent whatever `--reason` says. `--reason` is logged text, never evidence.
2. **One way to hear the owner.** Only text the hook receives as the user's prompt can release a hold or grant an
   override. The hook records the SHA-256 of the prompt, the session id and the time next to the release, so each
   release can be traced to one owner message.
3. **Anchored phrases only.** An order counts when it opens the prompt ("go ahead", "admin override", "remove that
   hold", "clear all holds"). A sentence that only mentions a hold, asks about one, or negates one does not count.
4. **Not from relayed text.** A prompt that begins with a tag or wrapper the harness uses for non-person content
   (task notifications, relays from other sessions, tool output) is not an owner order. The hook ignores it.
5. **Narrow reach.** An owner order releases holds and grants the existing time-boxed overrides. It never lifts the
   catastrophic, secret and self-protect floors. Those keep their own rules.
6. **Tell the agent the right thing.** Hook messages and saved lessons stop telling an agent to run person-only
   commands. They say which step is blocked and that the owner can answer in chat. (Lesson text is rewritten at
   capture time, see `scrubSelfUnblockAdvice` in `scripts/feedback-loop.js`.)

## Optional later step: a standing order

If the owner wants agents to release holds without a fresh message each time, the owner signs one standing order in
their own terminal (`! thumbgate owner-order sign --scope holds --ttl 7d`). The order is an HMAC over scope and expiry
using a key in a file that the self-protect gate already guards. The hook honours it only for `holds release`, with an
audit line per use. An agent cannot create it, so it cannot forge it. This is a larger change and needs its own review
before any code.

## Alternatives rejected

- Honour `--reason` text that quotes the owner. Forgeable by any agent.
- Detect "the owner just spoke" by reading the transcript from the CLI. The transcript is writable by the agent's tools.
- Remove the self-unblock gate for holds. A hold is the owner's own objection, so releasing it is the owner's act.

## Accepted trade-offs

- A relayed message that looks like a plain user prompt cannot be told apart from the owner's by the hook. Anchoring
  and the narrow reach in step 5 limit the damage to releasing a hold.
- A thumbs-down hold is cheap to place and now rarer (a rated reply that cannot be read holds nothing), so asking the
  owner to type one sentence is acceptable.

## Verification

- Unit tests for the phrase matcher: orders release, questions and negations do not.
- A replay through the real prompt hook: thumbs-down, then "do an admin override and remove that hold", hold gone,
  audit line present.
- A test that `thumbgate holds release --reason="owner said so"` from an agent shell is still refused.
