---
"thumbgate": minor
---

Opt-in lesson dose experiment (`THUMBGATE_LESSON_DOSE=on`, or a list such as `1,3`). Each session is shown 1, 2 or 3 prompt lessons, picked by a hash so the session keeps its dose. The top lesson is the same at every dose, so `thumbgate effect` can say whether showing more lessons beside it cuts repeats, makes no difference, or starts to interfere, with the best dose, the fewest lessons that do as well, and the change per doubling. Off by default. Borrowed from arXiv 2611.40122 ("Video models are in-context learners").
