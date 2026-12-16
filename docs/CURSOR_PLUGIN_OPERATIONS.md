# Cursor Plugin Operations

## What each surface does

- Cursor Marketplace: install and metadata distribution surface
- Team Marketplace: private repo-backed install surface for Cursor Teams and Enterprise
- Cursor Directory: discoverability surface only

## Canonical identity

- Display name: `ThumbGate`
- Plugin slug: `thumbgate`
- npm package: `thumbgate`
- MCP server label inside the plugin config: `thumbgate`

## Update behavior

- Runtime path: the Cursor plugin launches `npx -y thumbgate@latest serve`.
- npm releases: publishing a new npm package can update the runtime that Cursor installs or launches.
- Marketplace metadata: `npm publish` does not update the listing description, screenshots, README copy, or directory profile.
- Team refresh: if a Team Marketplace is repo-backed, enable Auto Refresh when the admin UI exposes it.

## Release workflow

1. Merge the version bump to `main`; a GitHub Release is cut for it. The npm `latest` tag is held at an older version (1.93.0 on 15 Dec 2026), so `npx thumbgate@latest` and `npm view thumbgate version` report that held version, not the newest GitHub release.
2. Verify the newest release with `gh release view --repo IgorGanapolsky/ThumbGate`, and compare it with `npm view thumbgate version`.
3. Bump plugin manifests when plugin copy, assets, or packaging changed.
4. Refresh the public Marketplace submission or Team Marketplace repo when metadata changed.
5. Refresh Cursor Directory copy separately when the positioning changes.

## Positioning rules

- Lead with the user problem: known mistakes repeating in agent workflows.
- Lead with outcome before architecture: Pre-Action Checks, prevention rules, proof.
- Mention history-aware lesson distillation when the surface allows a vague thumbs signal to become a concrete lesson.
- Keep `DPO` and `Thompson Sampling` in the body or tags, not the first sentence.
- Keep proof near the pitch by linking [VERIFICATION_EVIDENCE.md](./VERIFICATION_EVIDENCE.md).
- In manual forms, use the display name for `Name` and keep the slug for package/config paths only.
- **Marketplace-listing claims must reflect review status.** The Cursor Marketplace submission was filed 2026-05-19. On 16 Dec 2026, `npm run cursor:marketplace:doctor:json` still reports `publicStatus: not_live`.

## Publication Doctor

Run this before making any Cursor Marketplace claim:

```bash
npm run cursor:marketplace:doctor
npm run cursor:marketplace:doctor:json
```

The doctor validates the local bundle and checks the public listing URL. If it reports `publicStatus: not_live`, the only authoritative next check is the logged-in dashboard at `https://cursor.com/dashboard/plugins`, because only the private dashboard can distinguish draft, pending, rejected, approved, or absent submission state.

## Suggested short description

ThumbGate checks shell commands before they run. Give a command a thumbs-down to flag matching retries. Learned rules warn by default.

## Suggested long description

ThumbGate checks shell commands before they run. Give a command a thumbs-down to flag matching retries. Learned rules warn by default.

When the feedback is a vague thumbs-down, ThumbGate can distill the lesson from up to 8 prior recorded entries and the failed tool call, then keep a linked 60-second follow-up session open for later clarification.

## Suggested manual submission fields

- Name: `ThumbGate`
- Description: `ThumbGate checks shell commands before they run. Give a command a thumbs-down to flag matching retries. Learned rules warn by default.`
- Repository URL: `https://github.com/IgorGanapolsky/ThumbGate`
- Homepage: `https://thumbgate.ai/guide`
- Revenue pack: `node scripts/cursor-marketplace-revenue-pack.js --write-docs`
- **2026-05-19**: Submitted ThumbGate to Cursor Marketplace via `cursor.com/marketplace/publish`. Asset verified. Awaiting manual review.
- **2026-06-24**: Local Cursor marketplace metadata aligned to package `1.27.15`; public listing still reports `not_live`.
- **2026-12-16**: Local bundle version matches package `1.101.3`; public listing still reports `not_live`.
