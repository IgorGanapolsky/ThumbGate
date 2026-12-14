#!/usr/bin/env python3
"""falconpy-bridge.py — read-only JSON bridge from ThumbGate to CrowdStrike Falcon.

The Node side (src/integrations/crowdstrike/falcon-context.js) sends one request on
stdin and reads one JSON object from stdout. Nothing else is written to stdout, and no
credential is ever echoed back.

Request   {"op": "query_hosts" | "query_iocs" | "query_detects", "params": {"filter": "...", "limit": 1}}
Response  {"ok": true, "resources": [...], "meta": {"count": 0, "sdk": "..."} }
        | {"ok": false, "error": "<code>" | "<code>: <detail>"}

Credentials come from the environment only:
  FALCON_CLIENT_ID, FALCON_CLIENT_SECRET, and optionally FALCON_BASE_URL (for a non-US-1 cloud).

FalconPy is optional. When it is not importable the bridge answers
{"ok": false, "error": "falconpy_unavailable"} and the receipt records that, rather than
pretending the check happened.
"""

import json
import os
import sys


def emit(payload):
    sys.stdout.write(json.dumps(payload, default=str))
    sys.stdout.write("\n")
    sys.stdout.flush()


def status_of(response):
    if not isinstance(response, dict):
        return None
    return response.get("status_code")


def errors_of(response):
    if not isinstance(response, dict):
        return "unexpected_response"
    errors = response.get("errors") or []
    if not errors:
        return "http_%s" % (status_of(response),)
    first = errors[0] or {}
    return str(first.get("message") or first.get("code") or "api_error")[:200]


def resources_of(response):
    resources = response.get("resources")
    return resources if isinstance(resources, list) else []


def resolve(service, names):
    """First method FalconPy actually exposes, so a renamed operation reports itself instead of raising."""
    for name in names:
        method = getattr(service, name, None)
        if callable(method):
            return method
    return None


def main():
    try:
        request = json.load(sys.stdin)
    except Exception:
        emit({"ok": False, "error": "unreadable_request"})
        return 1

    op = request.get("op")
    params = request.get("params") or {}
    query_filter = params.get("filter")
    try:
        limit = max(1, min(100, int(params.get("limit") or 1)))
    except Exception:
        limit = 1

    if op not in ("query_hosts", "query_iocs", "query_detects"):
        emit({"ok": False, "error": "operation_not_read_only: %s" % (op,)})
        return 1
    if not isinstance(query_filter, str) or not query_filter.strip():
        emit({"ok": False, "error": "missing_filter"})
        return 1

    try:
        import falconpy  # noqa: F401
    except Exception:
        emit({"ok": False, "error": "falconpy_unavailable"})
        return 0

    client_id = (os.environ.get("FALCON_CLIENT_ID") or "").strip()
    client_secret = (os.environ.get("FALCON_CLIENT_SECRET") or "").strip()
    if not client_id or not client_secret:
        emit({"ok": False, "error": "no_credentials"})
        return 0

    kwargs = {"client_id": client_id, "client_secret": client_secret}
    base_url = (os.environ.get("FALCON_BASE_URL") or "").strip()
    if base_url:
        kwargs["base_url"] = base_url

    sdk_version = str(getattr(falconpy, "__version__", "unknown"))

    try:
        if op == "query_hosts":
            # GET /devices/combined/devices/v1 — full device records, scope hosts:read.
            service = falconpy.Hosts(**kwargs)
            call = resolve(service, ["query_devices_by_filter_combined", "QueryDevicesByFilterCombined"])
            if call is None:
                emit({"ok": False, "error": "sdk_method_missing: query_devices_by_filter_combined"})
                return 0
            response = call(filter=query_filter, limit=limit)
            if status_of(response) != 200:
                emit({"ok": False, "error": "api_error: %s" % errors_of(response)})
                return 0
            resources = resources_of(response)

        elif op == "query_iocs":
            # GET /iocs/queries/indicators/v1 then /iocs/entities/indicators/GET/v1, scope ioc-management:read.
            service = falconpy.IOC(**kwargs)
            search = resolve(service, ["indicator_search", "indicator_search_v1", "IndicatorSearch"])
            fetch = resolve(service, ["get_indicator", "get_indicator_details", "GetIndicator"])
            if search is None:
                emit({"ok": False, "error": "sdk_method_missing: indicator_search"})
                return 0
            response = search(filter=query_filter, limit=limit)
            if status_of(response) != 200:
                emit({"ok": False, "error": "api_error: %s" % errors_of(response)})
                return 0
            ids = resources_of(response)[:limit]
            if not ids:
                resources = []
            elif fetch is None:
                emit({"ok": False, "error": "sdk_method_missing: get_indicator"})
                return 0
            else:
                details = fetch(ids=ids)
                if status_of(details) != 200:
                    emit({"ok": False, "error": "api_error: %s" % errors_of(details)})
                    return 0
                resources = resources_of(details)

        else:  # query_detects
            # GET /detects/queries/detects/v1 then /detects/entities/summaries/GET/v1, scope detections:read.
            service = falconpy.Detects(**kwargs)
            search = resolve(service, ["query_detects", "QueryDetects"])
            fetch = resolve(service, ["get_detect_summaries", "GetDetectSummaries"])
            if search is None:
                emit({"ok": False, "error": "sdk_method_missing: query_detects"})
                return 0
            response = search(filter=query_filter, limit=limit)
            if status_of(response) != 200:
                emit({"ok": False, "error": "api_error: %s" % errors_of(response)})
                return 0
            ids = resources_of(response)[:limit]
            if not ids:
                resources = []
            elif fetch is None:
                emit({"ok": False, "error": "sdk_method_missing: get_detect_summaries"})
                return 0
            else:
                details = fetch(ids=ids)
                if status_of(details) != 200:
                    emit({"ok": False, "error": "api_error: %s" % errors_of(details)})
                    return 0
                resources = resources_of(details)

    except Exception as exc:  # transport, auth, TLS: one code, no stack trace, no secret
        emit({"ok": False, "error": "bridge_exception: %s" % type(exc).__name__})
        return 0

    emit({"ok": True, "resources": resources[:limit], "meta": {"count": len(resources[:limit]), "sdk": sdk_version}})
    return 0


if __name__ == "__main__":
    sys.exit(main())
