---
"thumbgate": minor
---

The hosted connector has a new tool, `add_thumbs_down_note`, for saving a thumbs-down. It only adds a note to its own file and never changes anything saved before, so it is labelled as a write that destroys nothing and an app may offer to always allow it. `recall` and `retrieve_lessons` return these notes. They do not count toward prevention rules, `search_lessons` or the thumb counts; `capture_feedback` still does that and is unchanged.
