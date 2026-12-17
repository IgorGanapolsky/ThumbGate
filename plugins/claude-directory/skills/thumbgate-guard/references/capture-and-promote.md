# Hosted feedback fields

Submit only the fields below, with text approved specifically for storage. A generic reaction is insufficient. Ask the user for the missing detail before making any request.

| Field | Example |
|---|---|
| `signal` | `down` |
| `context` | Deployment status verification |
| `whatWentWrong` | The reported version was never checked. |
| `whatToChange` | Verify the deployed version before announcing success. |

A successful capture is evidence of a saved correction. Verify promotion separately with `prevention_rules`. A warning permits the action. A deny verdict requires a local enforcement hook to prevent execution. Never run the action to demonstrate a block.
