# AWS Partner Network (APN) & AWS Marketplace AI Agents & Tools — Foundational Technical Review (FTR) Readiness

**Product:** ThumbGate (Pre-Action Policy Decision Point & Cross-Session Safety Memory for AI Coding Agents)  
**Target Listings:** [AWS Partner Solutions Finder (`aws.amazon.com/partners/`)](https://aws.amazon.com/partners/) · AWS Marketplace — AI Agents and Tools (Software Path / ISV)  
**Canonical Domain:** `https://thumbgate.ai`  
**Owner Contact:** Igor Ganapolsky (`igor@igorganapolsky.com`)

---

## 1. AWS-Native & Interoperable Architecture

ThumbGate integrates directly with AWS agentic development and enterprise observability ecosystems:

1. **AWS Kiro PreToolUse Guardrails:** Native `~/.kiro/hooks/thumbgate.json` integration with narrowed self-protection (`self-protect-kiro-hooks` scoped exclusively to `~/.kiro/hooks/`), zero-latency default-deny blocks on catastrophic shell/SQL commands, and cross-session thumbs-down rule learning.
2. **Amazon Bedrock AgentCore Gateway & Strands Agents Compatibility:**
   - **OpenID AuthZEN 1.0 PDP:** `GET https://thumbgate.ai/.well-known/authzen-configuration` -> `POST /access/v1/evaluation` & `/access/v1/evaluations` for deterministic policy evaluation before tool execution.
   - **Model Context Protocol (MCP):** `GET https://thumbgate.ai/.well-known/mcp/server-card.json` + OAuth 2.1 PKCE discovery (`/.well-known/oauth-protected-resource`).
   - **Agent2Agent (A2A) v1.0 & v0.3:** `GET https://thumbgate.ai/.well-known/agent-card.json` (plus `/.well-known/agent.json`) and live JSON-RPC 2.0 + SSE endpoint `POST https://thumbgate.ai/a2a` (`message/send`, `message/stream`, `tasks/get`, `tasks/cancel`).
3. **OTLP Observability (CloudWatch OTLP / Coralogix AWS US2):** Native zero-dependency OTLP/HTTP trace and log exporter (`scripts/otel-exporter.js`) supporting `CORALOGIX_REGION=us2` (`https://ingress.us2.coralogix.com`) and generic `OTEL_EXPORTER_OTLP_ENDPOINT` targets with automatic secret redaction.

---

## 2. AWS Foundational Technical Review (FTR) Self-Assessment Matrix

| FTR Pillar | Requirement | ThumbGate Control & Evidence |
| --- | --- | --- |
| **Security & Data Privacy** | Zero customer training, encryption in transit, secret hygiene | 100% local-first pre-action evaluation; ThumbGate never trains models on customer code or shell history. HTTPS-only endpoints, fail-closed `redactSecrets()` on telemetry/OTLP payloads, CodeQL + GitGuardian + Snyk + Socket Security CI gates. |
| **Identity & Access** | Least-privilege auth, no embedded credentials | OAuth 2.1 PKCE + Bearer API keys; zero hardcoded secrets (`check-package-scan.js`, `secret-scanner.js`). |
| **Reliability & Health** | Automated health monitoring and graceful degradation | Live `GET /health` endpoint verifying build SHA, storage, hosted config, and Stripe checkout prices; read-only filesystem fallback (`EACCES`/`EROFS` resilient). |
| **Operational Excellence** | Reproducible CI/CD, deterministic testing, incident runbooks | Sharded CI test matrix, safety benchmark corpus (`evals/safety`), Elephant-Goldfish design reviews on gate/billing changes, Sentry + OTLP observability. |

---

## 3. AWS Marketplace — AI Agents & Tools Listing Metadata

- **Product Title:** ThumbGate — Pre-Action Guardrails & Safety Memory for AI Coding Agents
- **Category:** AI Agents and Tools -> Agent Guardrails, Governance & Policy Enforcement
- **Protocol Tags:** `MCP`, `A2A`, `OpenID AuthZEN 1.0`, `OTLP`, `AWS Kiro`, `Amazon Bedrock AgentCore`
- **Pricing Model:** Free MIT Open-Source Core (local CLI/hooks) + Pro (`$19/mo` or `$149/yr`) & Team (`$24/seat/mo`) via AWS Marketplace Private Offers / SaaS Subscription.
- **Deployment Options:** 1-line CLI (`curl -fsSL https://thumbgate.ai/install.sh | sh`), Self-Hosted Docker/Container PDP, or Hosted MCP/A2A/AuthZEN Gateway.
