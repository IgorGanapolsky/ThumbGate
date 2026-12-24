# Codex Plugin Operations

## What each surface does

- Codex install page: human install and trust-building surface
- Proof-backed setup guide: self-serve activation surface after install intent
- Codex marketplace or plugin directory: actual Codex plugin install surface
- GitHub release bundle: portable plugin review, offline handoff, and manual marketplace surface

## Install policy

- Primary CTA: [Install the CLI](https://thumbgate.ai/install), then run `thumbgate init --agent codex`.
- Secondary CTA: Codex Plugins or marketplace install when a user's Codex build exposes it
- Tertiary CTA: download the zip for review, offline delivery, or manual marketplace wiring

Do not present the release zip as a one-click Codex Desktop installer. A user must extract the folder and install or enable it through Codex Plugins, a Codex marketplace source, or the CLI setup path.

## Canonical identity

- Display name: `ThumbGate`
- Plugin slug: `thumbgate`
- CLI executable: `thumbgate`
- MCP server label inside the plugin config: `thumbgate`

## Update behavior

- Runtime path: Codex launches `thumbgate serve` from PATH.
- Update the CLI with the GitHub release installer, then restart Codex.
- Install page copy: updating the runtime does not update the Codex install page, setup guide, screenshots, or proof-linked operator copy.
- Bundle refresh: the direct zip and the install docs need their own release verification path.

## Release workflow

1. Merge the version bump to `main` and verify the matching GitHub release asset.
2. Check the installed version against the release using `thumbgate --version`.
3. Verify the latest direct bundle is available at `https://github.com/IgorGanapolsky/ThumbGate/releases/latest/download/thumbgate-codex-plugin.zip`.
4. Verify the install page leads with CLI setup before the zip download.
5. Refresh the install page, setup guide, and release-bundle positioning when proof links or offer order change.

## Marketplace status language

- Repo-local Codex marketplace: `codex plugin marketplace list --json` must show `thumbgate-plugin-catalog` before claiming local Codex marketplace availability.
- Installed local plugin: `codex plugin list --json` must show `codex-profile@thumbgate-plugin-catalog` before claiming the current machine has it installed.
- OpenAI curated plugin directory: do not claim ThumbGate is listed there until the Codex plugin directory itself shows ThumbGate. As of 2026-06-24, the verified path is repo-local marketplace plus CLI setup, not public curated directory approval.
- Release bundle: do not claim the latest GitHub bundle is current unless `releases/latest/download/thumbgate-codex-plugin.zip` resolves to the current package version.

## Positioning rules

- Lead with one repeated Codex workflow mistake before architecture.
- Use the install page first when the buyer needs trust, screenshots, or context before download.
- Use the setup guide after the buyer wants the tool path; keep it as the primary self-serve install path.
- Use the zip link only after the user understands it is an extracted plugin folder, not an installer.
- Keep proof near the paid motion by linking [VERIFICATION_EVIDENCE.md](./VERIFICATION_EVIDENCE.md).
- Keep pricing and traction claims aligned with [COMMERCIAL_TRUTH.md](./COMMERCIAL_TRUTH.md).
- Do not claim installs, revenue, or marketplace approval without command evidence.

## Suggested short description

Auto-updating MCP plugin and hook launcher for Codex with Pre-Action Checks, thumbs-up/down feedback memory, and a local-first Reliability Gateway.

## Suggested manual submission fields

- Name: `ThumbGate`
- Install page: `https://thumbgate.ai/codex-plugin`
- Setup guide: `https://thumbgate.ai/guide`
- Direct bundle: `https://github.com/IgorGanapolsky/ThumbGate/releases/latest/download/thumbgate-codex-plugin.zip`
- Repository URL: `https://github.com/IgorGanapolsky/ThumbGate`
- Revenue pack: `node scripts/codex-plugin-revenue-pack.js --write-docs`
