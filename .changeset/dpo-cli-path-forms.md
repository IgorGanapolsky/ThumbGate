---
"thumbgate": patch
---
export-dpo-pairs.js accepts --input <path>, --output <path> and a bare input path, and reports a clear error when a path is missing instead of an ERR_INVALID_ARG_TYPE stack trace.
