---
description: Review a command for destructive risk before it runs, name what it would touch, and suggest a safer form.
argument-hint: "<command to review>"
allowed-tools: Read, Grep, Glob, LS
---

Use the thumbgate-destructive-command-review skill to review this command. Never execute it or any variant of it.

Command to review: $ARGUMENTS

If no command was given, ask the user for one and stop.

Classify the risk as Critical, High, Medium or Low, name what the command would touch, and give a verdict of Do not run as written, Run only after a check, or Low risk. Offer a safer form and the checks to run first when they apply.
