---
"thumbgate": patch
---
An agent can no longer clear a thumbs-down hold or relax ThumbGate through its own shell: turning holds off and piping an approval into the Kiro capture hook are now refused for every agent, and the Kiro and Pax gates now apply the same security baseline as the other agents, so they refuse releasing holds, switching gates off and uninstalling. You can still run `thumbgate holds release` or `thumbgate holds off` in your own terminal.
