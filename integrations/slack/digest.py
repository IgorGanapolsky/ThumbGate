#!/usr/bin/env python3
"""Post a daily ThumbGate decision digest from a JSONL log."""

import argparse
import collections
import datetime as _datetime
import json
import os
import sys
import urllib.request

VALID_DECISIONS = {"allow", "warn", "deny"}
FLAGGED_DECISIONS = {"warn", "deny"}
SLACK_POST_MESSAGE_URL = "https://slack.com/api/chat.postMessage"
# Slack truncates chat.postMessage text past 40,000 characters (and only warns).
# Stay well under it so the totals and the repeated-action summary always arrive.
MAX_DIGEST_CHARS = 35000


def parse_timestamp(value):
    if not isinstance(value, str) or not value.strip():
        raise ValueError("timestamp must be a non-empty ISO 8601 string")
    normalized = value[:-1] + "+00:00" if value.endswith("Z") else value
    try:
        return _datetime.datetime.fromisoformat(normalized)
    except ValueError as exc:
        raise ValueError("timestamp must be an ISO 8601 timestamp") from exc


def validate_event(event):
    if not isinstance(event, dict):
        raise ValueError("each JSONL entry must be a JSON object")
    for field in ("action", "rule", "decision"):
        if not isinstance(event.get(field), str) or not event[field].strip():
            raise ValueError("%s must be a non-empty string" % field)
    if event["decision"] not in VALID_DECISIONS:
        raise ValueError("decision must be one of: allow, warn, deny")
    if "timestamp" not in event:
        raise ValueError("timestamp is required in each JSONL entry")
    parse_timestamp(event["timestamp"])
    return event


def event_local_date(event):
    timestamp = parse_timestamp(event["timestamp"])
    # astimezone() treats a naive datetime as local time and converts aware
    # datetimes to the machine's local timezone.
    return timestamp.astimezone().date()


def current_local_date():
    return _datetime.datetime.now().astimezone().date()


def format_digest(events, day=None):
    day = day or current_local_date()
    todays_events = [event for event in events if event_local_date(event) == day]
    if not events:
        return "No decisions"

    denials = [event for event in todays_events if event["decision"] == "deny"]
    flagged_counts = collections.Counter(
        (event["action"], event["rule"])
        for event in todays_events
        if event["decision"] in FLAGGED_DECISIONS
    )
    repeated = [(action, rule, count) for (action, rule), count in flagged_counts.items() if count > 1]

    header = ["Daily ThumbGate decisions — %s" % day.isoformat(), "Denials (%d):" % len(denials)]

    # The repeated-action summary and the day note come after the denial list
    # but are reserved first, so a long denial list is cut instead of them.
    tail = ["Repeated flagged actions (warn/deny; same action + rule):"]
    if repeated:
        for action, rule, count in repeated:
            tail.append("• {action} / {rule}: {count} times".format(action=action, rule=rule, count=count))
    else:
        tail.append("• None")
    if not todays_events:
        tail.append("No decisions for this local day.")

    denial_lines = [
        "• {action} / {rule} — {timestamp}".format(
            action=event["action"], rule=event["rule"], timestamp=event["timestamp"]
        )
        for event in denials
    ] or ["• None"]

    def size(parts):
        return sum(len(part) + 1 for part in parts)

    # Room for the "... more not listed" note, so the total never passes the cap.
    budget = MAX_DIGEST_CHARS - size(header) - size(tail) - 80
    shown = []
    used = 0
    for line in denial_lines:
        if used + len(line) + 1 > budget:
            break
        shown.append(line)
        used += len(line) + 1
    omitted = len(denial_lines) - len(shown)
    if omitted:
        shown.append("• … %d more denials not listed (Slack message size limit); see the JSONL log." % omitted)

    text = "\n".join(header + shown + tail)
    if len(text) > MAX_DIGEST_CHARS:
        # Only reachable when the repeated-action summary alone is too long.
        cut = "\n… digest cut at %d characters (Slack message size limit); see the JSONL log." % MAX_DIGEST_CHARS
        text = text[: MAX_DIGEST_CHARS - len(cut)] + cut
    return text


def read_events(path):
    source = open(path, "r", encoding="utf-8") if path else sys.stdin
    try:
        events = []
        for line_number, line in enumerate(source, 1):
            if not line.strip():
                continue
            try:
                event = json.loads(line)
            except json.JSONDecodeError as exc:
                raise ValueError("invalid JSON on line %d: %s" % (line_number, exc.msg)) from exc
            events.append(validate_event(event))
        return events
    finally:
        if path:
            source.close()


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


def main(argv=None):
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("jsonl_file", nargs="?", help="JSONL decision log (default: stdin)")
    args = parser.parse_args(argv)
    events = read_events(args.jsonl_file)
    post_message(format_digest(events))
    return 0


if __name__ == "__main__":
    try:
        raise SystemExit(main())
    except (ValueError, OSError, RuntimeError, json.JSONDecodeError) as exc:
        print("digest.py: %s" % exc, file=sys.stderr)
        raise SystemExit(1)
