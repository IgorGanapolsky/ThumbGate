---
"thumbgate": minor
---
`thumbgate audit-export --format otlp-traces` writes an OpenTelemetry traces document: one trace per agent session, one span per gate decision, deny shown as an error span. POST it to a collector's `/v1/traces`. Like the other non-JSON formats it leaves out the command and file paths. Export only; the gate itself is unchanged.
