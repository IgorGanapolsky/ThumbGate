---
"thumbgate": patch
---

A notes file written after a scratch-folder step (`mkdir -p dir && cat > notes.md <<'EOF' ...`) no longer trips the force-push gate when the notes merely mention a force push. A real push in the same command still blocks.
