# Concepts brief: approve-once for look-alike secrets

Source: Igor, 2 Dec 2026, relaying Cursor's feedback: "the useful change is an approve-once on the secret-exfiltration
hard block. That block has no approve path, so a value that only looks like a secret (an ARN, a client id) stops the
work and I can't continue even when you say yes. Mac YOLO already had approve-once for one exact command. The same on
that one ThumbGate rule would do it." The coordinator added: scoped, expiring, logged; real secrets still block.

Agreed shape (Elephant, no person available; assumptions written down):
- Only the person can approve, through the prompt hook (the same channel as `approve <file>` in
  scripts/person-approval.js). An agent tool or CLI call never grants it.
- The approval covers one exact tool call (fingerprint of tool name + tool input), once, within 10 minutes.
- Only heuristic findings are approvable (generic "secret = value" assignments and Sonar's generic detections).
  A known-format token (sk-, ghp_, AKIA, xox, sk_live_, JWT), a private key, a credentials file, env-var
  exfiltration or interpreter exfiltration is never approvable.
- Every grant and every use goes to the override audit log.
