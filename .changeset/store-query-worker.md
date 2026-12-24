---
"thumbgate": patch
---

On the hosted service, search, lesson search, the DPO export, the project list and the paid-order count of the public metrics run in one child process each at a time, so pages keep answering while an account's logs are read. Local servers and tenants are unchanged.
