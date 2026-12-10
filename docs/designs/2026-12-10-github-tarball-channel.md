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
| curl install script on thumbgate.ai | Replaces `npx` with a global install | No | Chosen. Installs a local file, which npm 12 does not block; CI installs it under npm 11 and 12 on Node 24. npm 10 and Node 18/20 are not tested in CI (the installer asks for Node 18.18+). |
| Claude Code plugin marketplace | Plugin path, not the CLI | No | Already shipped separately (`publish-claude-plugin.yml`); it does not replace the CLI. |
| New scoped npm package or second account | n/a | n/a | Prohibited by constraint. |

## Plan

1. A four-job workflow (`.github/workflows/publish-github-tarball.yml`) on pushes to `main` that touch `package.json`, `public/install.sh`, `config/channel-withdrawn.txt` or the workflow, a daily schedule, and manual dispatch (all refuse to run off `main`). Job `pack` (read-only token, no stored credentials) checks the version is a stable `x.y.z` and not withdrawn, packs the tarball (`npm pack --ignore-scripts`; `package.json` has no `prepack` or `prepublishOnly`, and its only `prepare` runs `bin/install-hooks.sh`, which installs git hooks and ships nothing), fixes the SHA-256 as a job output, runs `scripts/check-package-scan.js`, and uploads the files as an artifact before any dependency code runs. Job `test` (read-only) downloads the artifact, checks it against that SHA-256, and installs it with `public/install.sh` under npm 11 and again under npm 12, failing if `thumbgate --version` is wrong or `better-sqlite3` does not load. Job `publish` holds the write token and runs no dependency code: it re-checks the SHA-256 against the `pack` output and attaches `thumbgate-X.Y.Z.tgz`, `thumbgate-X.Y.Z.tgz.sha256` and `latest.txt` (one line: `X.Y.Z <sha256>`) to one long-lived prerelease named `channel-github`. Job `live` runs `public/install.sh` in dry-run mode against the real release with no override, unpinned and pinned. `channel-github` is not a `v*` tag, so it cannot collide with the npm workflow's tag creation.
2. `public/install.sh`, served at `https://thumbgate.ai/install.sh`, reads `latest.txt` (or `THUMBGATE_VERSION`), downloads the tarball and its SHA-256, refuses to install on any mismatch, then runs `npm install -g` on the local file. It retries with `--ignore-scripts` only when npm's error says dependency install scripts were refused (the npm 12 default), then rebuilds `better-sqlite3` and says so; any other failure is printed as it is. After installing it checks that `better-sqlite3` loads and warns if not. Pinned installs (`THUMBGATE_VERSION` set) do not read `latest.txt`, so the agreement check applies to unpinned installs only. Requirements: Node.js 18.18 or newer, npm, curl or wget, macOS or Linux (Windows: WSL). Downloads are HTTPS only, redirects included (curl `--proto =https --proto-redir =https`, wget `--https-only`); `THUMBGATE_BASE_URL` may be `https://` or `file://` only (`file://` for tests; wget cannot read it). The script body runs from one function called on its last line, so a truncated `curl | sh` runs nothing.
3. The install page and README stop claiming the npm copy is current, say npm is reviewing our publishing account, and show the one-line install.
4. Follow-up PR (not this change): the silent self-update falls back to this channel when npm's `latest` is behind it, with the same cooldown, self-test and rollback.

## Alternatives

- Wait for npm. Rejected as the only plan: replies have taken 8+ days in a recorded precedent (GitHub community discussion 213536, recorded in the project notes; no link kept), and nothing reaches users meanwhile. The appeals stay open in parallel.
- `npx github:` as the main route. Rejected because npm 12 blocks Git specs by default, the install runs `prepare` and builds from a checkout, and it tracks a branch or tag with no checksum.
- Attach the tarball to each `v*` release. Rejected: those releases are created by `publish-npm.yml` and the plugin workflows, which race over the same tag, and the tag is not created while a version bump is pending.
- Sign with a GitHub artifact attestation (`actions/attest-build-provenance`, GitHub-owned, checkable with `gh attestation verify`). Deferred, not rejected: it needs a pinned commit SHA for the action, and the repository-scoped session that wrote this change cannot read that repository to pin it. The concrete obstacle is only that lookup; the follow-up PR by 2026-12-17 adds it to the `pack` job with `id-token: write` and `attestations: write` there only.
- Use a GitHub environment with required reviewers for the `publish` job (a repository setting that makes a named person approve each run before it can write). Deferred: it would put a person back in the path of every release; the ship policy (`docs/ops/ship-pipeline.md`, `config/ship-policy.json`) lets routine releases merge without one. Recorded under Trust and honesty.

## Goals and non-goals

Goals: latest version installable today without the npm registry; honest pages; same-day rollback; works on npm 11 and 12 (both run in CI). Non-goals: replacing npm as the main channel once the publisher is reinstated; code signing; Windows-native support; self-update changes (follow-up PR).

## Trust and honesty

- The SHA-256 comes from the same GitHub release as the tarball, so it is an integrity check, not a second trust root. `latest.txt` repeats it and an unpinned install requires both to agree (a pinned install does not read `latest.txt`).
- Trust roots in series: (1) whoever can push to `main` (direct pushes are allowed by the ship policy, so one compromised credential or one bad agent run can publish; there is no human in this path); (2) the GitHub release assets; (3) thumbgate.ai and Railway, which serve `install.sh` itself, so a compromised deploy runs code on every `curl | sh` user whatever the checksum says. Users who do not want to trust (3) can download `install.sh` from the repository, or install the tarball by hand with the checksum from the release. Serving the pointer from thumbgate.ai too (two independent sources) is a follow-up.
- The tarball ships no `npm-shrinkwrap.json`, and npm ignores `package-lock.json` for global installs, so dependencies resolve at install time and can differ from what CI tested. Same as the npm package today.
- `scripts/check-package-scan.js` reads the working tree and is a regression guard for patterns npm flagged before. It passed the release npm rejected, so it is not a security control.
- No attestation yet (see Alternatives). Wording on every surface says "GitHub release tarball with a SHA-256 check", never "signed" or "verified provenance".

## Risks and rollback

- Single-vendor dependence on GitHub: if the repository or the release is suspended, the channel stops. Mitigation: npm once reinstated, and a Homebrew tap if we build one (not built, not claimed).
- Hosting the content npm flagged: the 1.92.1 diff held no malicious code (project notes, 2026-12-08) and 1.93.0 passed the scan, so we treat the rejection as a false positive; the appeals say so. If GitHub or npm rule otherwise, the channel is removed the same day and the pages revert.
- If npm reinstates the publisher: `install.sh` stays as an alternate route, and the install page wording goes back to "npm is current" in a PR the same day.
- Bad release. Order matters, because any workflow run that starts before the withdrawal is on `main` can re-ship the version:
  1. Put the version in `config/channel-withdrawn.txt` and get it onto `main` first (a PR through the ship gate, or a direct push for an emergency). Confirm with `git show origin/main:config/channel-withdrawn.txt`. `pack` skips withdrawn versions, and `publish` re-reads the file from `main` at run time and fails closed (an unreadable or empty list stops the publish), so a run already in flight also stops. A withdrawal changes what users read only after steps 2 and 3: the installer does not read the list, so a pinned install of a withdrawn version works until its assets are deleted.
  2. Repoint the pointer to the previous release: `gh release upload channel-github latest.txt --clobber` with that release's `X.Y.Z <sha256>` line. The agent runs this with the owner's `gh` credentials under the autonomy directive in `CLAUDE.md`; no other person is needed, so same-day rollback does not wait on anyone.
  3. Delete the bad `.tgz` and `.sha256` assets (`gh release delete-asset`). After step 1, re-running the workflow cannot restore them.
  Users already installed are not touched; the self-update follow-up adds the withdraw path. Pruning is not automated; whoever prunes by hand must never delete the version `latest.txt` points to.
- Immutable versions: `publish` never replaces a published tarball whose content differs; a pinned `THUMBGATE_VERSION=x.y.z` always means the same bytes. `latest.txt` moves only forward by `sort -V`.
- Upgrade interplay: `npm update -g thumbgate` or the existing silent self-update resolve against the registry's stale `latest`, so a user on this channel can be moved back to an older version until the self-update follow-up lands. The install page says to re-run the installer to update.
- The `live` job runs the checked-out `public/install.sh`, not the copy thumbgate.ai serves; the served copy is checked by hand after each Railway deploy (Detailed Plan, item 6).
- The `--ignore-scripts` retry also skips ThumbGate's own `postinstall`; it only prints a banner (`bin/postinstall.js`), so nothing is lost. CI installs under npm 12 but its default path is the same as npm 11, because the retry fires only on a refusal.
- CI installs `npm@12` from the registry unpinned, so a registry blip fails a publish run (it can be re-run); installs by users also need the registry for dependencies.
- Brief 404 window: `gh release upload --clobber` deletes and re-uploads `latest.txt`, so for a moment an unpinned install fails closed with "could not read latest.txt".
- Upload ordering: the tarball and checksum go up before `latest.txt`; a reader in between sees the old pointer and the old, intact files, and any mismatch fails closed.

## Files

- `.github/workflows/publish-github-tarball.yml` (new): jobs `pack`, `test` (read-only token), `publish` (`contents: write`) and `live`, as described in Plan. Runs only on `main` in `IgorGanapolsky/ThumbGate`.
- `public/install.sh` (new): the installer.
- `src/api/server.js`: adds a GET/HEAD route for `/install.sh`.
- `public/install.html`: new card and status rows; removes "canonical runtime install" and the npm version pill.
- `README.md`: install section for the case where npm is behind.
- `tests/install-sh.test.js` (new): checksum match, mismatch, bad version string, page claims.
- `config/channel-withdrawn.txt` (new): versions the workflow must never publish.
- `.changeset/github-tarball-channel.md` (new): the release note that triggers a version bump (changesets).

## Detailed Implementation Plan

1. Workflow triggers: `push` to `main` touching `package.json`, `public/install.sh`, `config/channel-withdrawn.txt` or the workflow, a daily schedule, and `workflow_dispatch`, all guarded by `github.ref == 'refs/heads/main'`. A concurrency group runs one at a time; GitHub keeps only the newest pending run, which is fine because every run builds from `main`. `pack` skips (so no later job runs) when the channel already carries the version (tarball, checksum and a pointer at or past it), which also stops a push that only edits `public/install.sh` from rebuilding.
2. Trigger scope and freshness: pushes that do not touch the listed paths do not refresh the channel, so freshness depends on the version-bump cadence, as with npm. A merge made with the default token does not start `push` workflows (ship-gate merges with a personal token when one is configured, otherwise the default token), so a daily scheduled run compares `latest.txt` with `package.json` on `main` and builds only when the channel is behind.
3. `publish` details (the withdrawal list is read from `main` and fails closed; lines are compared with CR and spaces stripped): create the `channel-github` prerelease if missing. If the tarball is already on it, it is never replaced: when our build differs (built from an earlier commit than the published one), keep the published tarball with a warning, repair the `.sha256` file from the published bytes if it is missing or wrong, and use the published digest for the pointer, so a half-finished earlier publish heals instead of staying red. If the tarball is not on it, upload the tarball first and the checksum second, then confirm both assets are listed. Only then write `latest.txt` if its version is not older than the current pointer (`sort -V`). `live` retries a few times because GitHub's asset CDN can serve the previous `latest.txt` briefly after an upload; if `live` fails the pointer is not rolled back automatically (it only detects), and the next daily run or the rollback steps handle it.
4. Installer inputs: `THUMBGATE_VERSION` must match `^[0-9]+\.[0-9]+\.[0-9]+$` before it is used in a URL. `THUMBGATE_BASE_URL`, `THUMBGATE_PREFIX`, `THUMBGATE_DRY_RUN` exist for mirrors and tests.
5. Server route: read `public/install.sh`, send as `text/x-shellscript; charset=utf-8`, `Cache-Control: public, max-age=300`, 404 JSON if missing, HEAD supported through `sendText`.
6. Verification after merge: run the workflow, then in a clean temp prefix run `curl -fsSL https://thumbgate.ai/install.sh | THUMBGATE_PREFIX=<tmp> sh` after the Railway rebuild and show `thumbgate --version` equals `package.json`; show live `/health` and `/dashboard` per CLAUDE.md.

## Accepted trade-offs

- Users get a global install, not `npx`. `thumbgate init` replaces `npx thumbgate init` on this route.
- A tampered release (compromised credential with push access to `main`) could ship a matching tarball and checksum. An attestation would prove only "built by this workflow from this repository", so it does not stop that; only a person approving each publish does. Accepted for now because the ship policy already lets routine changes reach `main` without a person, and the exposure is no larger than the npm route had. Follow-up with an owner (Claude, for Igor) and a date (2026-12-17): add a GitHub environment on `publish` with a short wait timer, and attestations on `pack`.
- Never create or recreate the `channel-github` release by hand with a personal token: `publish-claude-plugin.yml` and other workflows start on `release` events, which the default token does not trigger but a personal token does. If it must be recreated, do it with the default token inside the workflow.
- The first publish of a version can leave only the tarball on the release if the second upload fails; the installer needs the checksum, so that state is inert and the next run (daily at the latest) repairs it. If `latest.txt` is missing, unpinned installs fail closed until then.
- `channel-github` accumulates tarballs (about 3.9 MB each). Pruning to the newest 20 is a follow-up once it matters.
