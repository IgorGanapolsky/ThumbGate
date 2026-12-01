#!/usr/bin/env python3
"""Post one ThumbGate decision to Slack using only Python's standard library."""

import argparse
import datetime as _datetime
import json
import os
import sys
import urllib.request

VALID_DECISIONS = {"allow", "warn", "deny"}
SLACK_POST_MESSAGE_URL = "https://slack.com/api/chat.postMessage"


def _parse_timestamp(value):
    if not isinstance(value, str) or not value.strip():
        raise ValueError("timestamp must be a non-empty ISO 8601 string")
    normalized = value[:-1] + "+00:00" if value.endswith("Z") else value
    try:
        return _datetime.datetime.fromisoformat(normalized)
    except ValueError as exc:
        raise ValueError("timestamp must be an ISO 8601 timestamp") from exc


def validate_event(event):
    if not isinstance(event, dict):
        raise ValueError("event must be a JSON object")
    for field in ("action", "rule", "decision"):
        if not isinstance(event.get(field), str) or not event[field].strip():
            raise ValueError("%s must be a non-empty string" % field)
    if event["decision"] not in VALID_DECISIONS:
        raise ValueError("decision must be one of: allow, warn, deny")
    if "timestamp" in event:
        _parse_timestamp(event["timestamp"])
    return event


def format_message(event):
    event = validate_event(event)
    text = "ThumbGate decision: *{decision}*\nAction: `{action}`\nRule: `{rule}`".format(
        decision=event["decision"], action=event["action"], rule=event["rule"]
    )
    if "timestamp" in event:
        text += "\nTimestamp: " + event["timestamp"]
    return text


def post_message(text):
    token = os.environ.get("SLACK_BOT_TOKEN")
    channel = os.environ.get("SLACK_CHANNEL_ID")
    if not token:
        raise RuntimeError("SLACK_BOT_TOKEN is required")
    if not channel:
        raise RuntimeError("SLACK_CHANNEL_ID is required")

    payload = json.dumps({"channel": channel, "text": text}).encode("utf-8")
    request = urllib.request.Request(
        SLACK_POST_MESSAGE_URL,
        data=payload,
        headers={
            "Authorization": "Bearer " + token,
            "Content-Type": "application/json; charset=utf-8",
        },
        method="POST",
    )
    with urllib.request.urlopen(request, timeout=10) as response:
        result = json.loads(response.read().decode("utf-8"))
    if not result.get("ok"):
        raise RuntimeError("Slack chat.postMessage failed: %s" % result.get("error", "unknown error"))
    return result


def read_event(path):
    if path:
        with open(path, "r", encoding="utf-8") as source:
            return json.load(source)
    return json.load(sys.stdin)


def main(argv=None):
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("json_file", nargs="?", help="JSON event file (default: stdin)")
    args = parser.parse_args(argv)
    event = validate_event(read_event(args.json_file))
    post_message(format_message(event))
    return 0


if __name__ == "__main__":
    try:
        raise SystemExit(main())
    except (ValueError, OSError, RuntimeError, json.JSONDecodeError) as exc:
        print("notify.py: %s" % exc, file=sys.stderr)
        raise SystemExit(1)
