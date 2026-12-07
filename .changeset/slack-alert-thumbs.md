---
"thumbgate": patch
---

Add opt-in Slack 👍/👎 buttons under gate alerts (`THUMBGATE_SLACK_FEEDBACK_BUTTONS=1`), so a click on an alert records feedback through the Slack thumbs function. The Slack thumbs function now answers Slack at once and finishes the capture in the background, because Slack drops a click that is not answered within 3 seconds and the capture call took about 5.
