---
'thumbgate': patch
---

Close the open code-scanning alerts (product-facts regex and escaping, test URL checks) and make two gate messages say what the gate does: the deploy force-push block also denies `--force-with-lease`, and freeze mode blocks every edit.
