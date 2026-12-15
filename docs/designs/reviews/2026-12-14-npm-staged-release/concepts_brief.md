# npm staged release recovery
Author: Codex
Date: 2026-12-14

## Overview
Prepare one compliant npm release through the existing GitHub Actions identity, preserve human 2FA promotion, and issue a public receipt only after source, bytes and runtime are verified.

## Analysis and assumptions
Current source declares dual-use; direct OIDC publication conflicts with npm policy. The publisher restriction is unresolved, so uploads default to paused until an operator records reinstatement by enabling staging. Owner authentication and provider enforcement are external dependencies. The user has authorized fixes autonomously; no additional product decision is needed. No credentials, live staging, publication or customer billing are used for tests.

## Goals versus non-goals
Correct disclosure and staged/public state handling, bind artifacts to source, prevent automatic repeat attempts, preserve release checks. Do not change runtime update behavior, npm classification, branch protection, owner 2FA, prices or provider account state.

## Alternatives weighed
A one-line command replacement loses public verification. Token fallback conflicts with declared dual-use rules and does not lift an enforcement restriction. Unattended retries cannot distinguish an absent version from a reserved stage. A separate release service adds state and secrets; use the existing workflow, immutable attempt marker and GitHub artifacts.

## Decisions
One package-wide workflow; explicit stage and verify operations; durable per-version intent before upload; reviewed source and tested bytes in receipt; owner approval; verification may safely retry. Fresh design reviews precede implementation.

