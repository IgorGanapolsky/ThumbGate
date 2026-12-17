# Kiro pre-action acceptance contract (offline)
Run `node --test conformance/kiro/offline-preaction.test.cjs` (no packages required).

| Path | Evidence / status |
| --- | --- |
| Kiro IDE / V3 CLI pre-action for MCP | Vendor documents Pre Tool Use and exact MCP selectors; not exercised here |
| Kiro runtime exit/timeout behavior | No host test; no fail-closed guarantee |
| ThumbGate/Kiro product bridge | Not found in reviewed public checkout; not claimed |
| Synthetic brokered MCP dispatch | Tested without Kiro, network, shell execution, credentials, or side effects outside an in-memory sink |

Kiro's [hook triggers](https://kiro.dev/docs/hooks/types/) describe `@<server>/<tool>` matchers and `mcp_<server>_<tool>` event IDs. The fixture envelopes use only the fields needed for this example. The policy return value and exact explicit allow string in the test are **internal fixture conventions**, not Kiro wire responses. See Kiro's [hook actions](https://kiro.dev/docs/hooks/actions/) for the semantics of shell commands invoked by the hook; the hooked action can be MCP without being a shell tool. Different hook mechanisms/versions need separate validation.

A host-native veto or pending native approval must never be cleared by a broker allow. To claim Kiro enforcement, use an isolated Kiro test profile/version and a fake MCP sink; verify a native veto stays in force, a valid allow reaches the sink once, and failures (missing handler, empty/malformed output, timeout) reach it zero times. Validate coverage for all exposed routes to the fake action, including separately exposed tools. A broker-side timeout alone cannot guarantee a caller preserves the deny; a production fail-closed claim requires proof at the side-effect boundary. No profile or hook configuration is shipped in this fixture.

## A+ replay (synthetic specification)
The fixture exercises disallowed recipients, placeholders, missing annotated
attachments, collapsed spacing, and two claims made without a check in the
current turn. It also tests a valid fake send and verifies that positive guidance
alone never authorizes it. This is not a live Kiro capture, steering or tool-hook
test. Do not list Kiro as enforced in the production host matrix until a shipped
adapter passes these cases against a fake sink in an actual Kiro session.
