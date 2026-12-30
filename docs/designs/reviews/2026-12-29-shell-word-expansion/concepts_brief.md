# Concepts brief

- The baseline judges parsed words; bash judges words after brace expansion. The two must agree.
- One place (the parser) sees quoting, so expansion belongs there.
- Over-reading is acceptable (stricter); under-reading is not.
- Expansion must be bounded, and past the bound a person decides.
