---
'thumbgate': minor
---

A thumbs-down can now carry a one-tap reason (`reason`: wrong-action, bad-output, ignored-instruction, unverified-claim, unsafe, other) on `capture_feedback`, `POST /v1/feedback/capture` and `thumbgate capture --reason=`. With no typed words the reason becomes the lesson's "what went wrong", sets decision vs execution, and is stored on the event as `reason:<code>`. Also adds Slack building blocks (`scripts/slack-feedback.js`): the 👍/👎 `feedback_buttons` block, Slack signature check, and click-to-feedback mapping. No Slack route is wired yet.
