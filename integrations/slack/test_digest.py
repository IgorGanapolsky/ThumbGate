import datetime
import io
import json
import os
import unittest
from unittest import mock

import digest


class DigestTests(unittest.TestCase):
    def test_empty_log_posts_exact_message_content(self):
        self.assertEqual(digest.format_digest([], day=datetime.date(2026, 12, 1)), "No decisions")

    def test_digest_counts_denials_and_repeated_flagged_pairs_for_day(self):
        events = [
            {"action": "read_file", "rule": "sensitive", "decision": "warn", "timestamp": "2026-12-01T09:00:00"},
            {"action": "read_file", "rule": "sensitive", "decision": "deny", "timestamp": "2026-12-01T10:00:00"},
            {"action": "write_file", "rule": "other", "decision": "allow", "timestamp": "2026-12-01T11:00:00"},
            {"action": "read_file", "rule": "sensitive", "decision": "deny", "timestamp": "2026-11-30T10:00:00"},
        ]
        text = digest.format_digest(events, day=datetime.date(2026, 12, 1))
        self.assertIn("Denials (1):", text)
        self.assertIn("read_file / sensitive: 2 times", text)
        self.assertNotIn("2026-11-30", text)
        self.assertIn("Daily ThumbGate decisions — 2026-12-01", text)

    def test_no_decisions_for_current_day_is_explicit(self):
        events = [
            {"action": "a", "rule": "r", "decision": "allow", "timestamp": "2026-11-30T10:00:00"}
        ]
        text = digest.format_digest(events, day=datetime.date(2026, 12, 1))
        self.assertIn("No decisions for this local day.", text)

    def test_busy_day_stays_under_slack_limit_and_keeps_summary(self):
        events = [
            {"action": "read_file", "rule": "sensitive-path", "decision": "deny", "timestamp": "2026-12-01T09:00:00"}
            for _ in range(1000)
        ]
        text = digest.format_digest(events, day=datetime.date(2026, 12, 1))
        self.assertLessEqual(len(text), digest.MAX_DIGEST_CHARS)
        self.assertIn("Denials (1000):", text)
        self.assertIn("read_file / sensitive-path: 1000 times", text)
        self.assertRegex(text, r"… \d+ more denials not listed")

    def test_read_events_validates_jsonl_and_requires_timestamp(self):
        log = '{"action":"a","rule":"r","decision":"allow","timestamp":"2026-12-01T00:00:00Z"}\n'
        with mock.patch.object(digest.sys, "stdin", io.StringIO(log)):
            self.assertEqual(len(digest.read_events(None)), 1)
        with mock.patch.object(digest.sys, "stdin", io.StringIO('{"action":"a","rule":"r","decision":"allow"}\n')):
            with self.assertRaisesRegex(ValueError, "timestamp is required"):
                digest.read_events(None)

    def test_post_message_makes_one_mocked_request(self):
        response = mock.MagicMock()
        response.__enter__.return_value.read.return_value = b'{"ok":true}'
        with mock.patch.dict(os.environ, {"SLACK_BOT_TOKEN": "test-token", "SLACK_CHANNEL_ID": "C123"}, clear=True):
            with mock.patch.object(digest.urllib.request, "urlopen", return_value=response) as urlopen:
                digest.post_message("No decisions")
        urlopen.assert_called_once()
        request = urlopen.call_args.args[0]
        self.assertEqual(request.method, "POST")
        self.assertEqual(json.loads(request.data.decode("utf-8")), {"channel": "C123", "text": "No decisions"})


if __name__ == "__main__":
    unittest.main()
