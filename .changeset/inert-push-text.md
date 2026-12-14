---
"thumbgate": patch
---

The force-push gates no longer block a command that only writes a document file through a heredoc (`cat > notes.md <<'EOF'`) because the text mentions a force push. Real force pushes, including ones placed after such a heredoc, still deny. Quoted text in `echo`, `printf` and commit messages stays blocked on purpose: every cleaner tried for it was bypassed in review. Reported in the 14 Dec 2026 field report and added to the field-report regression suite.
