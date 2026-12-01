---
"thumbgate": minor
---

Thumbs-down checks that fail their 30-day replay only on false blocks are now narrowed and re-verified instead of staying warnings for good (generate-verify-revise, after Zeng, Assis & Wang, EMNLP 2026). The broadest narrower pattern that still catches the thumbed-down call under 2% false blocks blocks; the original draft keeps warning. Replay results report skill over having no check, and scorecard bar 1 now shows the no-ThumbGate baseline and a prevention skill next to the repeat rate.
