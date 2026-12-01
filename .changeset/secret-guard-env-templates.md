---
"thumbgate": patch
---

The secret guard no longer treats a local read of `.env.example`, `.env.sample`, `.env.template`, `.env.dist`, `.env.defaults` or `.env.tpl` as secret access, unless the template is a symlink or hard link. Uploading, piping or transferring any `.env*` file is still denied. A `github_pat_` placeholder without digits is not flagged, prose like "token verification-required" is no longer redacted, and `Authorization` headers are redacted in plain, quoted-JSON and escaped-JSON form.
