---
"thumbgate": minor
---

Measure what a lesson is worth. Set `THUMBGATE_LESSON_HOLDOUT=0.1` and ThumbGate holds back the matched prompt lessons on about 1 prompt in 10 (logged, not shown; gates still enforce). `thumbgate effect` then compares how often the same mistake came back with and without the lesson and reports "Lesson worth: N fewer repeats per 100" with a 95% interval once each arm has 20+ rows. Off by default. Idea from Gao & Bi, "What Is a Theory Worth to an LLM Solver?" (arXiv 2611.34751).
