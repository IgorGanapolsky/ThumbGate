---
"thumbgate": minor
---

For Claude, the hosted connector has a new tool, `add_thumbs_down_note`, for saving a thumbs-down. It only adds a note to its own file and never changes anything saved before, so it is labelled as a write that destroys nothing and an app may offer to always allow it. `recall`, `retrieve_lessons`, `search_lessons`, `prevention_rules`, the feedback stats and the lesson export read these notes beside the lessons, so they count as thumbs-downs. `capture_feedback` is unchanged.
