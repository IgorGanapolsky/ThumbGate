---
"thumbgate": patch
---
`thumbgate dashboard --open` opens the dashboard again. It had been opening the admin override page, which had no way back. The dashboard menu now has an Approvals link on your own machine, and the override page has a Dashboard link. Learned rules on the override page say in plain words whether they stop or warn the agent and show a readable command, and the approval box no longer looks filled in before you type. If no browser can be opened, the command says so instead of claiming it did, and on a Mac it still finds the browser when the terminal's PATH is broken. The plugin's dashboard commands now run the installed version instead of the old 1.93.0 npm package.
