---
review: adversarial
reviewer: egm-design
doc: docs/designs/2026-12-14-legacy-warning-privacy.md
doc_sha256: b104c67651e01f95e5961802205ec467eb9cb2cbcf26bd5fbe87958b72a570c5
reviewer_run: /root/privacy_critical_final
verdict: GO
blockers: 0
---

The first review by /root/privacy_critic returned NO-GO on fb21a4a52f5cb0b38481d104b66d61cb17d81bf3d9d7c065b411697f92bf51dd. The blocker was exposure of old messages in both changed and removed conflict records. The major issue was false conflicts and revision costs on unchanged rules. The revised design cleans both client and server responses, compares sanitized messages and tests both kinds of conflict. It also notes the limitation for previously stripped markers.

The independent second review found no blocker. Major. A client cannot undo an older server's revision or audit charge. The final text requires service-first rollout and limits the guarantee to upgraded services. Nit. A rule may retain up to 120 characters of context before the marker. This is now explicit in the trade-offs.
