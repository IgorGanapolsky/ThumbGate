'use strict';

/**
 * audit-formats.js: re-shape exported audit-trail rows for the tools a security team already runs.
 *
 *   thumbgate audit-export --format cef     one CEF line per decision (Splunk, Sentinel, ArcSight and similar)
 *   thumbgate audit-export --format otlp    one OpenTelemetry OTLP/JSON logs document (POST it to /v1/logs)
 *   thumbgate audit-export --format otlp-traces   one OTLP/JSON traces document, one trace per agent session (POST it to /v1/traces)
 *
 * The cef, otlp and otlp-traces formats carry the decision, the rule that fired, the tool name, host, session, agent, model and
 * ThumbGate version. Neither carries toolInput or the gate's free-text message (the command, file paths), which can hold a secret. The default
 * `--format json` keeps the full row for a local auditor.
 */

const crypto = require('crypto');

const SEVERITY = { deny: 8, block: 8, warn: 5, approve: 5, ask: 5, allow: 1 };

function cefEscapeHeader(value) {
  return String(value ?? '').replace(/\\/g, '\\\\').replace(/\|/g, '\\|').replace(/[\r\n]+/g, ' ');
}

function cefEscapeExt(value) {
  return String(value ?? '').replace(/\\/g, '\\\\').replace(/=/g, '\\=').replace(/[\r\n]+/g, ' ');
}

function verdictOf(row) {
  return String(row.verdict || row.decision || 'unknown').toLowerCase();
}

/** The gate's own message can name local file paths (task scope, protected files), so exports carry rule id and verdict only. */
function safeSummary(row) {
  return `${verdictOf(row)} by ${row.gateId || 'no gate'} on ${row.toolName || 'tool call'}`;
}

/** One CEF:0 line. Custom string fields: cs1 gate id, cs2 session, cs3 model, cs4 ThumbGate version. */
function toCef(row) {
  const verdict = verdictOf(row);
  const ext = [
    ['rt', Date.parse(row.timestamp) || ''],
    ['act', verdict],
    ['cs1Label', 'gateId'], ['cs1', row.gateId || ''],
    ['cs2Label', 'sessionId'], ['cs2', row.sessionId || ''],
    ['cs3Label', 'model'], ['cs3', row.model || ''],
    ['cs4Label', 'thumbgateVersion'], ['cs4', row.thumbgateVersion || ''],
    ['msg', safeSummary(row)],
    ['dvchost', row.host || ''],
    ['suser', row.agentId || ''],
    ['app', row.toolName || ''],
  ].map(([k, v]) => `${k}=${cefEscapeExt(v)}`).join(' ');
  return [
    'CEF:0', 'ThumbGate', 'ThumbGate gate',
    cefEscapeHeader(row.thumbgateVersion || '0'),
    cefEscapeHeader(row.gateId || 'allow'),
    cefEscapeHeader(`${verdict} ${row.toolName || 'tool call'}`),
    SEVERITY[verdict] ?? 3,
    ext,
  ].join('|');
}

function attr(key, value) {
  return value === null || value === undefined || value === '' ? null : { key, value: { stringValue: String(value) } };
}

/** An OTLP/JSON ExportLogsServiceRequest, ready to POST to a collector's /v1/logs. */
function toOtlpLogs(rows, { serviceName = 'thumbgate' } = {}) {
  const logRecords = rows.map((row) => {
    const verdict = verdictOf(row);
    const ms = Date.parse(row.timestamp);
    return {
      timeUnixNano: Number.isFinite(ms) ? String(BigInt(ms) * 1000000n) : '0',
      severityNumber: verdict === 'deny' ? 17 : verdict === 'warn' ? 13 : 9,
      severityText: verdict === 'deny' ? 'ERROR' : verdict === 'warn' ? 'WARN' : 'INFO',
      body: { stringValue: safeSummary(row) },
      attributes: [
        attr('thumbgate.verdict', verdict),
        attr('thumbgate.gate_id', row.gateId),
        attr('thumbgate.tool_name', row.toolName),
        attr('thumbgate.session_id', row.sessionId),
        attr('thumbgate.agent_id', row.agentId),
        attr('thumbgate.model', row.model),
        attr('host.name', row.host),
      ].filter(Boolean),
    };
  });
  const version = rows.find((r) => r.thumbgateVersion)?.thumbgateVersion;
  return {
    resourceLogs: [{
      resource: { attributes: [attr('service.name', serviceName), attr('service.version', version)].filter(Boolean) },
      scopeLogs: [{ scope: { name: 'thumbgate.audit' }, logRecords }],
    }],
  };
}

function hexId(seed, length) {
  return crypto.createHash('sha256').update(String(seed)).digest('hex').slice(0, length);
}

/**
 * An OTLP/JSON ExportTraceServiceRequest, ready to POST to a collector's /v1/traces.
 * One trace per agent session with a `thumbgate.session` root span (first to last decision) and one child span
 * per gate decision, so a Jaeger or Tempo view shows each tool call the gate saw and which ones it blocked.
 * Rows without a sessionId are grouped per project, agent, host and day. The audit log records no machine id,
 * so two producers with the same project, agent and host on one day still share a trace.
 * Span ids come from the row's hash-chain entry, else its audit record id, else its own content (never its
 * position in the export), so re-exporting with a different --since, --verdict or --limit gives the same ids.
 * Spans are grouped into one resource per recorded ThumbGate version, so a decision keeps the version that made it.
 * `host` is the agent adapter (claude-code, cursor), not a machine, so it is exported as `thumbgate.adapter`.
 * The session root's start, end and error status cover only the rows in this export: export a whole session in
 * one run, because successive --since batches of one session carry different root bounds.
 */
function toOtlpTraces(rows, { serviceName = 'thumbgate' } = {}) {
  const seen = new Map();
  const traces = new Map();
  for (const row of rows) {
    const verdict = verdictOf(row);
    const ms = Date.parse(row.timestamp);
    const nano = Number.isFinite(ms) ? BigInt(ms) * 1000000n : 0n;
    const day = Number.isFinite(ms) ? new Date(ms).toISOString().slice(0, 10) : 'unknown-day';
    // Sessionless rows are grouped per producer (project, agent, host) and day. `host` is only an adapter name,
    // so it alone never separates two machines.
    const producer = [row.projectKey, row.agentId, row.host].map((v) => v || '-').join('/');
    const traceKey = row.sessionId ? `session:${row.sessionId}` : `no-session:${producer}:${day}`;
    const content = [row.timestamp, row.gateId, row.toolName, verdict, row.sessionId, row.agentId, row.host].join('|');
    // The hash-chain entry, else the audit record's own unique id, else content (with an occurrence count).
    const identity = row.entryHash || (row.id ? `id:${row.id}` : content);
    const nth = seen.get(identity) || 0;
    seen.set(identity, nth + 1);
    const trace = traces.get(traceKey) || { traceId: hexId(`trace:${traceKey}`, 32), spans: [] };
    traces.set(traceKey, trace);
    trace.spans.push({
      row,
      nano,
      span: {
        traceId: trace.traceId,
        spanId: hexId(`span:${identity}:${nth}`, 16),
        parentSpanId: hexId(`root:${traceKey}`, 16),
        name: `thumbgate.gate ${verdict} ${row.toolName || 'tool call'}`,
        kind: 1,
        startTimeUnixNano: String(nano),
        endTimeUnixNano: String(nano),
        status: verdict === 'deny' || verdict === 'block' ? { code: 2, message: safeSummary(row) } : { code: 1 },
        attributes: [
          attr('thumbgate.verdict', verdict),
          attr('thumbgate.gate_id', row.gateId),
          attr('thumbgate.tool_name', row.toolName),
          attr('thumbgate.session_id', row.sessionId),
          attr('thumbgate.agent_id', row.agentId),
          attr('thumbgate.model', row.model),
          attr('thumbgate.adapter', row.host),
        ].filter(Boolean),
      },
    });
  }
  const byVersion = new Map();
  for (const [traceKey, trace] of traces) {
    const times = trace.spans.map((s) => s.nano);
    const start = times.reduce((a, b) => (b < a ? b : a));
    const end = times.reduce((a, b) => (b > a ? b : a));
    const first = trace.spans[0].row;
    const root = {
      traceId: trace.traceId,
      spanId: hexId(`root:${traceKey}`, 16),
      name: 'thumbgate.session',
      kind: 1,
      startTimeUnixNano: String(start),
      endTimeUnixNano: String(end),
      status: { code: trace.spans.some((s) => s.span.status.code === 2) ? 2 : 1 },
      attributes: [attr('thumbgate.session_id', first.sessionId), attr('thumbgate.adapter', first.host)].filter(Boolean),
    };
    // The session root is emitted once, under the version of the session's first decision.
    const rootVersion = first.thumbgateVersion || '';
    const rootGroup = byVersion.get(rootVersion) || [];
    byVersion.set(rootVersion, rootGroup);
    rootGroup.push(root);
    for (const { row, span } of trace.spans) {
      const version = row.thumbgateVersion || '';
      const group = byVersion.get(version) || [];
      byVersion.set(version, group);
      group.push(span);
    }
  }
  return {
    resourceSpans: [...byVersion].map(([version, spans]) => ({
      resource: { attributes: [attr('service.name', serviceName), attr('service.version', version)].filter(Boolean) },
      scopeSpans: [{ scope: { name: 'thumbgate.audit' }, spans }],
    })),
  };
}

/** Format JSON-line rows (the output of exportAuditLines) as `json` (unchanged), `cef`, `otlp` or `otlp-traces`. Returns lines. */
function formatExport(jsonLines, format = 'json') {
  const fmt = String(format || 'json').toLowerCase();
  if (fmt === 'json' || fmt === 'ndjson') return jsonLines;
  if (!['cef', 'otlp', 'otlp-traces'].includes(fmt)) throw new Error(`unknown --format "${format}" (use json, cef, otlp or otlp-traces)`);
  const rows = jsonLines.map((line) => JSON.parse(line));
  if (fmt === 'cef') return rows.map(toCef);
  if (fmt === 'otlp-traces') return rows.length ? [JSON.stringify(toOtlpTraces(rows))] : [];
  return rows.length ? [JSON.stringify(toOtlpLogs(rows))] : [];
}

module.exports = { toCef, toOtlpLogs, toOtlpTraces, formatExport };
