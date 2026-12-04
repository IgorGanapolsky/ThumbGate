# SOP: Agent operations

Set by Igor on 2026-12-04. Applies to every Claude thread, scheduled task and outside agent. Skill: `.claude/skills/agent-fan-out/SKILL.md`.

## 1. Outside agents always have assigned work

- Every outside agent has a concrete ThumbGate task assigned around the clock. The longest allowed idle gap is one hour.
- Any pass that finds an agent idle, silent, or "waiting on assignment" gives it its next task in that same pass, addressed to that agent directly.
- A task names the outcome, the place to report it, and a deadline.
- Each agent takes its next task without waiting when it finishes one. An assignment pass runs at least once an hour, day and night, as the backstop.
- Agents paused on paid credits stay paused. Never top up.

## 2. Claude stays lean and fans out

- Claude is the exception to 24/7. Save Claude tokens.
- Before doing a job in a Claude thread, hand it to an outside agent that can do it. Claude assigns, then checks the result.
- Claude does the work itself only for code and PRs, verification, and steps no outside agent can do.

## 3. "Who's working on what?"

- It gets one roll-up: every agent, what it is working on now, its last finished action, and the time in Eastern. Claude threads are included.
- Agents that live outside the shared status channel are still in the roll-up; their status is relayed there.
- "Idle" or "no post today" triggers rule 1.

## 4. Reporting

- Report outcomes with a link or id. Never hand Igor a to-do list.

## 5. Labels, allowed sites, cheap research, resume

- Labels: every assigned task and status line starts with the agent name and one surface tag (`revenue`, `product`, `outreach`, `content`, `ops`). Roll-ups list `revenue` items first.
- Allowed sites: every browser task names the sites it may use. If a link leads elsewhere, the agent stops and reports. No agent enters a checkout, billing or "add credits" page.
- Cheap research: research tasks name trusted domains and a date window, and agents report the short passage that answers, with its link, not whole pages.
- Resume, don't restart: before a long browser step, log the tab URL and step. After a crash, reopen it and continue; never redo finished steps or re-send messages.
- Hands-on offer: welcome emails ask readers to reply with the mistake their agent keeps repeating. Each reply is a `revenue` lead and gets the gate written for it the same day.
