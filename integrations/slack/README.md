# Slack decision observability

ThumbGate locally evaluates a proposed tool call before it runs. This integration reports those decisions to Slack for team visibility; it is observability only, not enforcement. It does not provide a sandbox, firewall, containment, or universal blocking.

## Requirements

- Python 3 (standard library only; no external dependencies)
- A Slack bot token with the minimum OAuth scope `chat:write`
- `SLACK_BOT_TOKEN` and `SLACK_CHANNEL_ID` environment variables

Each invocation makes exactly one `chat.postMessage` API request. The scripts do not send telemetry.

## Notify one decision

```sh
export SLACK_BOT_TOKEN='xoxb-…'
export SLACK_CHANNEL_ID='C0123456789'
python3 integrations/slack/notify.py event.json
# Or pass one JSON object on standard input:
echo '{"action":"read_file","rule":"sensitive-path","decision":"warn"}' | python3 integrations/slack/notify.py
```

The JSON object requires non-empty string fields `action`, `rule`, and `decision`; `decision` must be `allow`, `warn`, or `deny`. An optional `timestamp` must be an ISO 8601 timestamp (a trailing `Z` is accepted). If omitted, the notification leaves the timestamp out.

## Daily JSONL digest

```sh
python3 integrations/slack/digest.py decisions.jsonl
# Or read JSONL from standard input:
cat decisions.jsonl | python3 integrations/slack/digest.py
```

Each nonblank JSONL line is one JSON object with the same required `action`, `rule`, and `decision` fields, plus a required ISO 8601 `timestamp`. Timestamps with offsets are converted to the machine's local timezone before grouping by local calendar day; naive timestamps are treated as local time. The digest includes all `deny` decisions for the current local day and repeated flagged action/rule pairs. A flagged decision is `warn` or `deny`; a pair is repeated when it appears at least twice that day. The message stays under 35,000 characters (Slack truncates past 40,000): on a busy day the denial list is cut and ends with how many denials were left out, while the totals and the repeated-action summary are always kept. An empty input log posts exactly `No decisions`. A nonempty log without current-day events posts a dated digest indicating there were no decisions for that day.

## Tests

Run from the repository root:

```sh
python3 -m unittest discover -s integrations/slack
```

The tests mock HTTP requests and make no network calls.
