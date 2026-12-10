# GitHub tarball install channel (npm-independent distribution)

Date: 2026-12-10. Status: proposed (research facts verified 2026-12-10). Owner: Claude (CTO), for Igor Ganapolsky.

## Problem

npm's publish-time scanner rejected `thumbgate@1.92.1` on 2026-12-08 and suspended the trusted publisher "ThumbGate GHA publish-npm". Every later publish fails with E404 on the PUT. npm still serves 1.93.0 as `latest` while production runs 1.94.3. Appeals are open (npm Support ticket #5125089, GitHub Support ticket #5123798) with no reply yet. Users install with `npx thumbgate`, so releases such as rule-preview (PR 6008) and the share-rules CSP fix (PR 5996) never reach them, and the install page tells them `thumbgate@1.94.3` is live on npm, which is false.

Constraints: no paid tools; no second npm account, no new npm package name and no manual `npm publish` while suspended (it would route around npm's decision, and a community precedent shows an interactive publish got an account suspended); honest wording on every surface.

## Research (Dec 2026)

| Route | Works for `npx`? | Needs auth? | Verdict |
| --- | --- | --- | --- |
| GitHub Packages npm registry | Only with `.npmrc` scope mapping | Yes: a personal access token even for public packages (docs.github.com, "working with the npm registry") | Rejected: every user would need a token. |
| `npx github:IgorGanapolsky/ThumbGate#vX.Y.Z` | Yes on npm 10/11 (verified 2026-12-10: printed 1.94.3 in 52 s, with `prepare` run) | No | Keep as a documented fallback only. npm 12 (released 2026-07-08, [GitHub changelog](https://github.blog/changelog/2026-06-09-upcoming-breaking-changes-for-npm-v12/)) sets `--allow-git` to `none` by default, so it fails there without `--allow-git=all`, and it builds from a Git checkout, not a reviewed artifact. |
| Install from a release tarball URL (`npm i -g <https url>`) | Yes on npm 10/11 | No | npm 12 also sets `--allow-remote` to `none`. A local file path is not blocked (`--allow-file` is unchanged), so download first, then install the file. |
| JSR | `npx jsr` / `deno` only | No | Rejected: JSR publishes TypeScript/ESM modules to its own registry; ThumbGate is a Node CLI with native dependencies. |
| Homebrew tap | `brew install` | No | Good later (formula with a tarball URL and SHA-256), macOS/Linux only, can live in this repo with `brew tap IgorGanapolsky/thumbgate <repo url>`. Not verifiable from this sandbox, so not claimed. |
| curl install script on thumbgate.ai | Replaces `npx` with a global install | No | Chosen. Works on npm 10, 11 and 12 because it installs a local file. |
| Claude Code plugin marketplace | Plugin path, not the CLI | No | Already shipped separately (`publish-claude-plugin.yml`); it does not replace the CLI. |
| New scoped npm package or second account | n/a | n/a | Prohibited by constraint. |

## Plan

1. A two-job workflow on pushes to `main` that touch `package.json`, `public/install.sh` or the workflow (and manual dispatch, which also refuses to run off `main`). Job `build` has a read-only token and stored credentials turned off, because it runs dependency code: it packs the tarball (`npm pack --ignore-scripts`; the package has no `prepack` or `prepublishOnly`, only `prepare`, which builds nothing that ships), writes its SHA-256, runs `scripts/check-package-scan.js`, installs the tarball with `public/install.sh` under npm 11 and again under npm 12, checks `thumbgate --version`, and uploads the files as a job artifact. Job `publish` holds the write token and runs no dependency code: it re-checks the SHA-256 and attaches `thumbgate-X.Y.Z.tgz`, `thumbgate-X.Y.Z.tgz.sha256` and `latest.txt` (one line: `X.Y.Z <sha256>`) to one long-lived prerelease named `channel-github`. That is not a `v*` tag, so it cannot collide with the npm workflow's tag creation.
2. `public/install.sh`, served at `https://thumbgate.ai/install.sh`, reads `latest.txt` (or `THUMBGATE_VERSION`), downloads the tarball and its SHA-256, refuses to install on any mismatch, then runs `npm install -g` on the local file. It retries with `--ignore-scripts` only when npm's error says dependency install scripts were refused (the npm 12 default), then rebuilds `better-sqlite3` and says so; any other failure is printed as it is. After installing it checks that `better-sqlite3` loads and warns if not. Requirements: Node.js 18.18 or newer, npm, curl or wget, macOS or Linux (Windows: WSL). Downloads are HTTPS only, redirects included, unless a test or mirror sets `THUMBGATE_BASE_URL`. The script body runs from one function called on its last line, so a truncated `curl | sh` runs nothing.
3. The install page and README stop claiming the npm copy is current, say npm is reviewing our publishing account, and show the one-line install.
4. Follow-up PR (not this change): the silent self-update falls back to this channel when npm's `latest` is behind it, with the same cooldown, self-test and rollback.

## Alternatives

- Wait for npm. Rejected as the only plan: replies have taken 8+ days in precedent, and nothing reaches users meanwhile. The appeals stay open in parallel.
- `npx github:` as the main route. Rejected because npm 12 blocks Git specs by default, the install runs `prepare` and builds from a checkout, and it tracks a branch or tag with no checksum.
- Attach the tarball to each `v*` release. Rejected: those releases are created by `publish-npm.yml` and the plugin workflows, which race over the same tag, and the tag is not created while a version bump is pending.
- Sign with a GitHub artifact attestation (`actions/attest-build-provenance`, GitHub-owned, checkable with `gh attestation verify`). Deferred, not rejected: it needs a pinned commit SHA for the action, and the repository-scoped session that wrote this change cannot read that repository to pin it. Follow-up PR by 2026-12-17 adds it to the `build` job with `id-token: write` and `attestations: write` there only.
- Use a GitHub environment with required reviewers for the `publish` job. Deferred: it needs a repository setting and a reviewer, which would put a person back in the path of every release that Igor's ship policy removed. Recorded under Risks.

## Goals and non-goals

Goals: latest version installable today without the npm registry; honest pages; same-day rollback; works on npm 10, 11 and 12. Non-goals: replacing npm as the main channel once the publisher is reinstated; code signing; Windows-native support; self-update changes (follow-up PR).

## Trust and honesty

- The SHA-256 comes from the same GitHub release as the tarball, so it is an integrity check, not a second trust root. `latest.txt` repeats it and the installer requires both to agree.
- Trust roots in series: (1) whoever can push to `main` (direct pushes are allowed by the ship policy, so one compromised credential or one bad agent run can publish; there is no human in this path); (2) the GitHub release assets; (3) thumbgate.ai and Railway, which serve `install.sh` itself, so a compromised deploy runs code on every `curl | sh` user whatever the checksum says. Users who do not want to trust (3) can download `install.sh` from the repository, or install the tarball by hand with the checksum from the release. Serving the pointer from thumbgate.ai too (two independent sources) is a follow-up.
- The tarball ships no `npm-shrinkwrap.json`, and npm ignores `package-lock.json` for global installs, so dependencies resolve at install time and can differ from what CI tested. Same as the npm package today.
- `scripts/check-package-scan.js` reads the working tree and is a regression guard for patterns npm flagged before. It passed the release npm rejected, so it is not a security control.
- No attestation yet (see Alternatives). Wording on every surface says "GitHub release tarball with a SHA-256 check", never "signed" or "verified provenance".

## Risks and rollback

- Single-vendor dependence on GitHub: if the repository or the release is suspended, the channel stops. Mitigation: the Homebrew tap and npm (once reinstated) remain.
- Hosting the content npm flagged: the 1.92.1 diff held no malicious code and 1.93.0 passed the scan, so we treat the rejection as a false positive; the appeals say so. If GitHub or npm rule otherwise, the channel is removed the same day and the pages revert.
- If npm reinstates the publisher: `install.sh` stays as an alternate route, and the install page wording goes back to "npm is current" in a PR the same day.
- Bad release: delete the tarball, its `.sha256` and repoint `latest.txt` to the previous version with `gh release upload channel-github latest.txt --clobber` (mutating only through a reviewed maintainer, never by re-running the workflow, which does not overwrite a published version). Pruning must never delete the version `latest.txt` points to. Users already installed are not touched; the self-update follow-up adds the withdraw path.
- Immutable versions: `publish` never replaces a published tarball whose content differs; a pinned `THUMBGATE_VERSION=x.y.z` always means the same bytes. `latest.txt` moves only forward by `sort -V`.
- Upload ordering: the tarball and checksum go up before `latest.txt`; a reader in between sees the old pointer and the old, intact files, and any mismatch fails closed.

## Files

- `.github/workflows/publish-github-tarball.yml` (new): `build` (read-only token) packs, scans and smoke-installs under npm 11 and 12; `publish` (`contents: write`) attaches the files. Runs only on `main` in `IgorGanapolsky/ThumbGate`.
- `public/install.sh` (new): the installer.
- `src/api/server.js`: adds a GET/HEAD route for `/install.sh`.
- `public/install.html`: new card and status rows; removes "canonical runtime install" and the npm version pill.
- `README.md`: install section for the case where npm is behind.
- `tests/install-sh.test.js` (new): checksum match, mismatch, bad version string, page claims.
- `.changeset/github-tarball-channel.md` (new).

## Detailed Implementation Plan

1. Workflow trigger: `push` to `main` touching `package.json`, `public/install.sh` or the workflow, plus `workflow_dispatch`; both guarded by `github.ref == 'refs/heads/main'`. A concurrency group serializes runs without cancelling. Source changes without a version bump do not refresh the channel; ship them by bumping the version, as with npm.
2. `build` steps: checkout (pinned SHA, `persist-credentials: false`), setup-node 24, `node scripts/sync-version.js --check`, pack to `out/`, sha256, `node scripts/check-package-scan.js`, smoke install with `THUMBGATE_BASE_URL=file://$PWD THUMBGATE_VERSION=<v> THUMBGATE_PREFIX=$RUNNER_TEMP/prefix sh public/install.sh` and `thumbgate --version` equal to the version, then `npm install -g npm@12` and the same again, then `upload-artifact`.
3. `publish` steps: `download-artifact`, re-check SHA-256, create the `channel-github` prerelease if missing, skip with a notice if the version is already published with a different checksum, otherwise upload the tarball and `.sha256` in one command, then (separate command) write and upload `latest.txt` only if the version is not older than the current pointer.
4. Installer inputs: `THUMBGATE_VERSION` must match `^[0-9]+\.[0-9]+\.[0-9]+$` before it is used in a URL. `THUMBGATE_BASE_URL`, `THUMBGATE_PREFIX`, `THUMBGATE_DRY_RUN` exist for mirrors and tests.
5. Server route: read `public/install.sh`, send as `text/x-shellscript; charset=utf-8`, `Cache-Control: public, max-age=300`, 404 JSON if missing, HEAD supported through `sendText`.
6. Verification after merge: run the workflow, then in a clean temp prefix run `curl -fsSL https://thumbgate.ai/install.sh | THUMBGATE_PREFIX=<tmp> sh` after the Railway rebuild and show `thumbgate --version` equals `package.json`; show live `/health` and `/dashboard` per CLAUDE.md.

## Accepted trade-offs

- Users get a global install, not `npx`. `thumbgate init` replaces `npx thumbgate init` on this route.
- A tampered release (compromised credential with push access to `main`) could ship a matching tarball and checksum. The follow-up attestation and an environment gate are the mitigations; the wording does not overclaim.
- `channel-github` accumulates tarballs (about 3.9 MB each). Pruning to the newest 20 is a follow-up once it matters.
