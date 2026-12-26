# Design Note: Honest Progress From Your Own Thumbs (Feedback Loop)

- **Date:** 2026-12-26
- **Tracking:** Prompt referenced `AGENT-4399`; matching Linear issue for in-product thumb gamification/progress is `AGENT-4392` (*Gamification inside the product: reward a user's own thumbs (streaks, progress)*; `AGENT-4399` in Linear is Gate precision / `force-with-lease`).
- **Scope:** UI, status bar output, local dashboard data, and opt-out settings only. Zero changes to gate decisions, release scripts, billing, or GitHub Actions workflows.

## 1. Problem

A one-minute visitor game lives at `thumbgate.ai/play` (PRs #6961, #6979), and PR #7017 (`90e8090`) added colored/flashing thumbs to the status bar. Nothing in the product yet shows a user concrete, honest progress earned from their own thumbs: how many lessons they taught, how many repeat mistakes local gates blocked, or their current streak of clean actions.

## 2. Coordination With Open PRs and Liveness Work

- **Open PR audit (`gh api repos/IgorGanapolsky/ThumbGate/pulls?state=open&per_page=100`):** Checked all 25 open PRs on 2026-12-26. Zero open PRs touch `scripts/statusline*`, `scripts/dashboard*`, `public/dashboard.html`, or liveness/progress settings.
- **Merged status-bar work (PR #7017, commit `90e8090`):** Already ships `scripts/statusline-effects.js` (`~/.thumbgate/statusline-effects.json`, CLI `thumbgate statusline-effects`, env `THUMBGATE_STATUSLINE_GAMIFY` / `THUMBGATE_STATUSLINE_FLASH`) and `scripts/statusline-pulse.js`.
- **Backlog liveness (`AGENT-4386`):** Not yet opened as a PR.
- **Coordination decision:** Do not create a second settings file or competing CLI command. Extend `scripts/statusline-effects.js` (`~/.thumbgate/statusline-effects.json`) while keeping `resolveEffects(env)` byte-for-byte backwards-compatible (`{ gamify, flash }`) for PR #7017's contract and tests, and add `resolveAllEffects(env)` for the full effect map (`gamify`, `flash`, `statusProgress`, `dashboardProgress`).

## 3. Honest Real-Data Calculation (`scripts/thumb-progress.js`)

All numbers come strictly from local JSONL logs. No synthetic XP, points, multipliers, or fabricated scores.

| Metric | Local Data Source | Definition |
| --- | --- | --- |
| `lessonsTaught` | `memory-log.jsonl` | Count of real `error` + `learning` records (deduplicated by `id`). `0` when absent. |
| `repeatsBlocked` | `audit-trail.jsonl` (and `gate-stats.json` fallback when audit tail is capped) | Count of real `deny`/`block` gate decisions. `0` when absent. |
| `cleanStreak` | `audit-trail.jsonl` + human rows in `feedback-log.jsonl` | Consecutive real `allow` actions since the most recent human thumbs-down (`signal` in `down`/`negative`/`thumbs_down`). Any human thumbs-down resets the streak to `0`. `deny`, `block`, `warn`, and `override` audit events never increment the streak. Automated/scraper/audit-trail feedback rows are excluded via `scripts/human-feedback.js` so they cannot falsely reset a human streak. |
| `bestStreak` | Same real timeline | Longest clean-action run observed in the same local log window. |

## 4. Settings (Every Effect On by Default)

Stored in `~/.thumbgate/statusline-effects.json` (shared with PR #7017). Precedence: environment variable -> settings file -> `true` (on by default). Gate evaluation never reads these settings.

- `gamify` (master switch, default `true`, env `THUMBGATE_STATUSLINE_GAMIFY=0`): turns off every effect when `false`.
- `flash` (default `true`, env `THUMBGATE_STATUSLINE_FLASH=0`): fresh-thumb flashing in status bar (PR #7017).
- `statusProgress` (default `true`, env `THUMBGATE_STATUSLINE_PROGRESS=0`): one short feedback-loop progress line in status bar output.
- `dashboardProgress` (default `true`, env `THUMBGATE_DASHBOARD_PROGRESS=0`): Feedback loop progress panel in the local dashboard (web + terminal).

CLI: `thumbgate statusline-effects [on|off] [--flash on|off] [--progress on|off] [--dashboard-progress on|off]`.
Local dashboard API (loopback-only, non-tenant): `GET /v1/settings/effects` and `POST /v1/settings/effects`.

## 5. Surfaces and Copy

Copy uses **feedback loop** everywhere across UI, CLI, status bar, and docs (plain language, no RL jargon).

1. **Status bar (`scripts/statusline.sh`):** When `statusProgress` is enabled, the folder is not excluded, and at least one real counter is non-zero (`lessonsTaught > 0 || repeatsBlocked > 0 || cleanStreak > 0`), prints one short line after the main line:
   `Feedback loop: <N> lessons taught · <M> repeats blocked · <K> clean streak`
   When `statusProgress` (or master `gamify`) is off, or there is no local data yet, nothing extra is printed. Note: consumers that render multiple status bar rows in Claude Code should keep `THUMBGATE_STATUSLINE_PLAIN=1` so OSC 8 links on row 1 do not suppress row 2.
2. **Local dashboard (`scripts/dashboard.js`, `scripts/project-dashboard.js`, `public/dashboard.html`, `src/api/server.js`):**
   - Attaches `thumbProgress` and `progressEffects` to local dashboard payloads (`/v1/dashboard` and project-scoped `/v1/dashboard`).
   - Renders a **Feedback loop progress** panel on the dashboard showing the three real numbers (plus reset/best streak note) and accessible native `<input type="checkbox" switch>` toggles for each effect.
   - Prints a compact **Feedback Loop Progress** block in `printDashboard` when `dashboardProgress` is enabled.

## 6. Alternatives Considered

- **Counting thumbs-up as clean actions when no audit log exists:** Rejected. A thumbs-up is feedback, not a clean tool action; substituting it would blur real data.
- **Separate settings file (`~/.thumbgate/gamification.json`):** Rejected. Duplicating `~/.thumbgate/statusline-effects.json` from PR #7017 would split effect toggles across two files and create drift with future `AGENT-4386` liveness toggles.

## 7. Files

- `docs/designs/2026-12-26-thumb-progress-feedback-loop.md` (this note)
- `scripts/thumb-progress.js` (pure local progress computation + status-bar line formatter + CLI)
- `scripts/statusline-effects.js` (extend shared settings store with `statusProgress` & `dashboardProgress`)
- `scripts/statusline.sh` (emit short progress line when enabled and non-empty)
- `scripts/dashboard.js`, `scripts/project-dashboard.js` (include `thumbProgress` + terminal summary)
- `src/api/server.js` (expose loopback-only `GET/POST /v1/settings/effects`)
- `public/dashboard.html` (Feedback loop progress panel + accessible effect switches)
- `bin/cli.js`, `docs/CLI-REFERENCE.md`, `package.json`, `.changeset/thumb-progress-feedback-loop.md`
- `tests/thumb-progress.test.js` + ratchet lockstep updates (`tests/package-boundary.test.js`, `tests/public-bundle-ratchet.test.js`, `tests/public-core-boundary.test.js`)
