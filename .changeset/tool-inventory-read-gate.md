---
"thumbgate": patch
---

Add an opt-in tool-inventory gate profile (integrations/tool-inventory-gate): with THUMBGATE_EXTRA_GATES pointing at it, connector or plugin suggestions, global installs and sign-up fetches are refused until `thumbgate satisfy --gate tool_inventory_read` is given an evidence file with `Inventory:` and `Checked:` lines. Off by default. Gates may now set `evidenceMustMatch` to require those lines in the evidence file.
