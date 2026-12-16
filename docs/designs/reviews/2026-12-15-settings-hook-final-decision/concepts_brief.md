# Settings hook decision order

The settings hook must return one decision while preserving independent denials, approval identity and single-use reservation accounting. The working assumption is that a host can execute immediately after the user answers a prompt. There is no reliable callback after approval. A canceled prompt may therefore cost a fresh reservation. The alternative of keeping the reservation usable after execution carries a higher risk.

Keep the current public protocol and storage. Validate with synthetic local authorizations, without running any provider command. Measure the order of decisions and the state of reservations after the hook exits. Preserve the existing review requirement for changes to settings and gate logic.
