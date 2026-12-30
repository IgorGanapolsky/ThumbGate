# ThumbGate Air-Gapped On-Premise Hub

Run ThumbGate's deterministic pre-action authorization engine, SQLite audit/receipt store, and dashboard entirely on your own servers, private VPC, or zero-internet air-gapped network.

## Quick Start (Zero External Egress)

```bash
docker compose -f deploy/on-prem/docker-compose.yml up -d --build
curl -fsS http://127.0.0.1:8787/health
```

## Optional Local LLM (100% On-Premise Dashboard Chat)

```bash
THUMBGATE_LOCAL_LLM_ENDPOINT=http://ollama:11434/v1/chat/completions \
  docker compose -f deploy/on-prem/docker-compose.yml --profile local-llm up -d
```

## Air-Gap Guarantees (`THUMBGATE_OFFLINE=1`)
- Hard-disables outbound telemetry (`PostHog`, `Sentry`, npm update checks) via `scripts/airgap-mode.js`.
- Persists all learned rules, gate receipts, and SQLite state locally in the `thumbgate_data` volume (`/data/thumbgate`).
- Drops all Linux capabilities (`cap_drop: ALL`) and runs as non-root `thumbgate` user bound to loopback `127.0.0.1:8787`.
