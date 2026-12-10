# GitHub tarball install channel (npm-independent distribution)

Date: 2026-12-10. Status: proposed. Owner: Claude (CTO), for Igor Ganapolsky.

## Problem

npm's publish-time scanner rejected `thumbgate@1.92.1` on 2026-12-08 and suspended the trusted publisher "ThumbGate GHA publish-npm". Every later publish fails with E404 on the PUT. npm still serves 1.93.0 as `latest` while production runs 1.94.3. Appeals are open (npm Support ticket #5125089, GitHub Support ticket #5123798) with no reply yet. Users install with `npx thumbgate`, so releases such as rule-preview (PR 6008) and the share-rules CSP fix (PR 5996) never reach them, and the install page tells them `thumbgate@1.94.3` is live on npm, which is false.

Constraints: no paid tools; no second npm account, no new npm package name and no manual `npm publish` while suspended (it would route around npm's decision, and a community precedent shows an interactive publish got an account suspended); honest wording on every surface.

## Research (Dec 2026)

| Route | Works for `npx`? | Needs auth? | Verdict |
| --- | --- | --- | --- |
| GitHub Packages npm registry | Only with `.npmrc` scope mapping | Yes: a personal access token even for public packages (docs.github.com, "working with the npm registry") | Rejected: every user would need a token. |
| `npx github:IgorGanapolsky/ThumbGate#vX.Y.Z` | Yes on npm 10/11 (verified 2026-12-10: printed 1.94.3 in 52 s, with `prepare` run) | No | Keep as a documented fallback only. npm 12 (released 2026-07-08) sets `--allow-git` to `none` by default, so it fails there without `--allow-git=all`, and it builds from a Git checkout, not a reviewed artifact. |
| Install from a release tarball URL (`npm i -g <https url>`) | Yes on npm 10/11 | No | npm 12 also sets `--allow-remote` to `none`. A local file path is not blocked (`--allow-file` is unchanged), so download first, then install the file. |
| JSR | `npx jsr` / `deno` only | No | Rejected: JSR publishes TypeScript/ESM modules to its own registry; ThumbGate is a Node CLI with native dependencies. |
| Homebrew tap | `brew install` | No | Good later (formula with a tarball URL and SHA-256), macOS/Linux only, can live in this repo with `brew tap IgorGanapolsky/thumbgate <repo url>`. Not verifiable from this sandbox, so not claimed. |
| curl install script on thumbgate.ai | Replaces `npx` with a global install | No | Chosen. Works on npm 10, 11 and 12 because it installs a local file. |
| Claude Code plugin marketplace | Plugin path, not the CLI | No | Already shipped separately (`publish-claude-plugin.yml`); it does not replace the CLI. |
| New scoped npm package or second account | n/a | n/a | Prohibited by constraint. |

## Plan

1. A workflow packs the tarball from `main` (`npm pack --ignore-scripts`), writes its SHA-256, scans it with the existing `scripts/check-package-scan.js`, installs it the way a user would (with `public/install.sh` into a temp prefix) and checks `thumbgate --version`, then attaches three files to one long-lived prerelease named `channel-github`: `thumbgate-X.Y.Z.tgz`, `thumbgate-X.Y.Z.tgz.sha256`, `latest.txt` (one line: `X.Y.Z <sha256>`). It is not a `v*` tag, so it cannot collide with the npm workflow's tag creation.
2. `public/install.sh`, served at `https://thumbgate.ai/install.sh`, reads `latest.txt` (or `THUMBGATE_VERSION`), downloads the tarball and its SHA-256, refuses to install on any mismatch, then runs `npm install -g` on the local file. On failure it retries with `--ignore-scripts` (npm 12 refuses unapproved dependency scripts) and tries to rebuild `better-sqlite3`.
3. The install page and README stop claiming the npm copy is current, say npm is reviewing our publishing account, and show the one-line install.
4. Follow-up PR (not this change): the silent self-update falls back to this channel when npm's `latest` is behind it, with the same cooldown, self-test and rollback.

## Alternatives

- Wait for npm. Rejected as the only plan: replies have taken 8+ days in precedent, and nothing reaches users meanwhile. The appeals stay open in parallel.
- `npx github:` as the main route. Rejected because npm 12 blocks Git specs by default, the install runs `prepare` and builds from a checkout, and it tracks a branch or tag with no checksum.
- Attach the tarball to each `v*` release. Rejected: those releases are created by `publish-npm.yml` and the plugin workflows, which race over the same tag, and the tag is not created while a version bump is pending.
- Sign with a GitHub artifact attestation. Deferred: it needs a pinned third-party action that this session could not look up (repository scope). SHA-256 on the same release protects against corruption and partial uploads, not against a compromised repository or release; the page must not claim more.

## Trust and honesty

The checksum comes from the same GitHub release as the tarball, so it is an integrity check, not a second trust root. Trust rests on the repository, the workflow and branch protection. Provenance attestations (npm's `--provenance` equivalent) are a follow-up. Wording on every surface says "GitHub release tarball with a SHA-256 check", never "signed" or "verified provenance".

## Files

- `.github/workflows/publish-github-tarball.yml` (new): builds, scans, smoke-installs and uploads the tarball. Permissions: `contents: write` only. Runs only in `IgorGanapolsky/ThumbGate`.
- `public/install.sh` (new): the installer.
- `src/api/server.js`: adds a GET/HEAD route for `/install.sh`.
- `public/install.html`: new card and status rows; removes "canonical runtime install" and the npm version pill.
- `README.md`: install section for the case where npm is behind.
- `tests/install-sh.test.js` (new): checksum match, mismatch, bad version string, page claims.
- `.changeset/github-tarball-channel.md` (new).

## Detailed Implementation Plan

1. Workflow trigger: `push` to `main` touching `package.json`, `public/install.sh` or the workflow, plus `workflow_dispatch`. A concurrency group serializes runs without cancelling.
2. Steps: checkout (pinned SHA, as other workflows), setup-node 24, `node scripts/sync-version.js --check`, pack to `out/`, sha256, `node scripts/check-package-scan.js`, smoke install with `THUMBGATE_BASE_URL=file://$PWD/out THUMBGATE_VERSION=<v> THUMBGATE_PREFIX=$RUNNER_TEMP/prefix sh public/install.sh`, assert `thumbgate --version` equals the version, `gh release view channel-github || gh release create channel-github --prerelease --latest=false`, write `latest.txt`, `gh release upload channel-github ... --clobber`.
3. `latest.txt` is written last, after the tarball and checksum upload, so a reader never sees a pointer to a missing file. A rerun for the same version overwrites with identical content.
4. Installer inputs: `THUMBGATE_VERSION` must match `^[0-9]+\.[0-9]+\.[0-9]+$` before it is used in a URL. `THUMBGATE_BASE_URL`, `THUMBGATE_PREFIX`, `THUMBGATE_DRY_RUN` exist for mirrors and tests.
5. Server route: read `public/install.sh`, send as `text/x-shellscript; charset=utf-8`, `Cache-Control: public, max-age=300`, 404 JSON if missing, HEAD supported through `sendText`.
6. Verification after merge: run the workflow, then in a clean temp prefix run `curl -fsSL https://thumbgate.ai/install.sh | THUMBGATE_PREFIX=<tmp> sh` after the Railway rebuild and show `thumbgate --version` equals `package.json`; show live `/health` and `/dashboard` per CLAUDE.md.

## Accepted trade-offs

- Users get a global install, not `npx`. `thumbgate init` replaces `npx thumbgate init` on this route.
- A tampered release (compromised repository token) could ship a matching tarball and checksum. Branch protection, the scan step and the follow-up attestation are the mitigations; the wording does not overclaim.
- `channel-github` accumulates tarballs (about 3.9 MB each). Pruning to the newest 20 is a follow-up once it matters.
