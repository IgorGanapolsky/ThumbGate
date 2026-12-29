---
'thumbgate': patch
---

Warn when a command would print a secret into the transcript (echo of a key, printenv, process.env, os.environ, docker inspect env). Stop treating an SSH public key as a credential.
