---
"thumbgate": patch
---

Close 13 evasion shapes the new mutation suite found: split-variable command names, function bodies, eval of printf, printf hex escapes piped to a shell, printf into xargs sh -c, find -exec sh -c, PowerShell -Command, -EncodedCommand and Remove-Item, cmd /c and wsl wrappers, Invoke-Expression after iwr, multi-command aliases, escaped quotes in variables, escaped quotes inside os.system/execSync strings, inline rmtree of system paths, rm of paths that resolve to root through .., $(( subshell )) substitutions, git checkout -f over local work, a remote added and pushed --all in one command, and MCP start_process tools. Also fixes a crash when a demoted security floor reached the warning merge.
