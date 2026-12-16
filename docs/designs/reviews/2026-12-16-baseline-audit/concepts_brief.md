# Baseline audit brief

PR #6479 already attempted to repair a misleading export. This is a retrospective review before revising that implementation. The operator needs evidence that the security baseline changed a decision and which rule did it. The repository already separates engine and browser decisions by source. Keep those records and use the same append-only writer.

Assumptions for this unattended review are that monitoring may fail, the hook must keep its verdict, and no new raw payload should enter the audit file. The scope is a policy-stage event. Call correlation across overlapping evaluations and redesign of the export format require separate work.
