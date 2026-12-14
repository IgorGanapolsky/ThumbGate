---
"thumbgate": patch
---

A thumbs-down now holds only an action that the reply it rates actually ran. Before, it held whatever command came last, so a thumb about a held reply put a hold on an unrelated shell function (14 Dec 2026 field report, usefulness 35/100). When the rated reply ran nothing, nothing is held. The confirmation line now says which reply the thumb attached to. Covered by `tests/thumb-attribution.test.js` in the field-report suite.
