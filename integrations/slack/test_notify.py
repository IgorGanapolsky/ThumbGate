import json
import os
import unittest
from unittest import mock

import notify


class NotifyTests(unittest.TestCase):
    def test_valid_event_and_optional_timestamp(self):
        event = {"action": "read_file", "rule": "sensitive-path", "decision": "warn"}
        self.assertEqual(notify.validate_event(event), event)
        event["timestamp"] = "2026-12-01T12:00:00Z"
        self.assertEqual(notify.validate_event(event), event)

    def test_rejects_invalid_decision_and_timestamp(self):
        with self.assertRaisesRegex(ValueError, "decision must be one of"):
            notify.validate_event({"action": "a", "rule": "r", "decision": "block"})
        with self.assertRaisesRegex(ValueError, "ISO 8601"):
            notify.validate_event(
                {"action": "a", "rule": "r", "decision": "allow", "timestamp": "yesterday"}
            )

    def test_format_message(self):
        text = notify.format_message(
            {
                "action": "read_file",
                "rule": "sensitive-path",
                "decision": "deny",
                "timestamp": "2026-12-01T12:00:00Z",
            }
        )
        self.assertIn("*deny*", text)
        self.assertIn("`read_file`", text)
        self.assertIn("Timestamp: 2026-12-01T12:00:00Z", text)

    def test_post_message_makes_one_mocked_request(self):
        response = mock.MagicMock()
        response.__enter__.return_value.read.return_value = b'{"ok":true}'
        with mock.patch.dict(os.environ, {"SLACK_BOT_TOKEN": "test-token", "SLACK_CHANNEL_ID": "C123"}, clear=True):
            with mock.patch.object(notify.urllib.request, "urlopen", return_value=response) as urlopen:
                notify.post_message("hello")
        urlopen.assert_called_once()
        request = urlopen.call_args.args[0]
        self.assertEqual(request.method, "POST")
        self.assertEqual(request.get_header("Authorization"), "Bearer test-token")
        self.assertEqual(json.loads(request.data.decode("utf-8")), {"channel": "C123", "text": "hello"})


if __name__ == "__main__":
    unittest.main()
