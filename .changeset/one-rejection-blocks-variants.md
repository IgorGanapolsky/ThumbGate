---
"thumbgate": patch
---

One rejection now covers more of the same delete: a thumbs-down typed in words alone (no recorded command) makes a rule when it names one literal folder, the same folder is recognised through globs (`build/*`), `$PWD/` paths, `pathlib.Path`, Ruby `FileUtils`, Perl `remove_tree` and shell-outs from Perl, Ruby and Node, and with `THUMBGATE_THUMBS_DOWN_BLOCKS=1` every spelling of a person's delete or force-push rule is refused, not only warned. `terraform apply -auto-approve` (also `--auto-approve`, `=true`) is now denied instead of asked.
