import io
import json
import unittest
from types import SimpleNamespace
from unittest.mock import patch

import pax_gate


class PaxGateTests(unittest.TestCase):
    @patch("pax_gate.subprocess.run")
    def test_deny_exits_two(self, run):
        run.return_value = SimpleNamespace(
            stdout=json.dumps(
                {
                    "permissionDecision": "deny",
                    "permissionDecisionReason": "blocked by policy",
                }
            )
        )
        with patch("sys.stdin", io.StringIO('{"tool_name":"Bash","tool_input":{}}')):
            self.assertEqual(pax_gate.main(), 2)

    @patch("pax_gate.subprocess.run")
    def test_real_gate_check_deny_shape_exits_two(self, run):
        # The exact shape scripts/gate-check-core.js denyOutput() prints.
        run.return_value = SimpleNamespace(
            stdout=json.dumps(
                {
                    "decision": "block",
                    "reason": "blocked by policy",
                    "hookSpecificOutput": {
                        "hookEventName": "PreToolUse",
                        "permissionDecision": "deny",
                        "permissionDecisionReason": "blocked by policy",
                    },
                }
            )
        )
        with patch("sys.stdin", io.StringIO('{"tool_name":"Bash","tool_input":{}}')):
            self.assertEqual(pax_gate.main(), 2)

    @patch("pax_gate.subprocess.run")
    def test_nested_allow_exits_zero(self, run):
        run.return_value = SimpleNamespace(
            stdout=json.dumps(
                {"hookSpecificOutput": {"hookEventName": "PreToolUse", "permissionDecision": "allow"}}
            )
        )
        with patch("sys.stdin", io.StringIO('{"tool_name":"Bash","tool_input":{}}')):
            self.assertEqual(pax_gate.main(), 0)

    @patch("pax_gate.subprocess.run")
    def test_allow_empty_object_exits_zero(self, run):
        run.return_value = SimpleNamespace(stdout="{}")
        with patch("sys.stdin", io.StringIO('{"tool_name":"Bash","tool_input":{}}')):
            self.assertEqual(pax_gate.main(), 0)

    @patch("pax_gate.subprocess.run")
    def test_warn_exits_zero(self, run):
        run.return_value = SimpleNamespace(
            stdout=json.dumps(
                {
                    "hookSpecificOutput": {
                        "additionalContext": "Review this operation"
                    }
                }
            )
        )
        with patch("sys.stdin", io.StringIO('{"tool_name":"Bash","tool_input":{}}')):
            self.assertEqual(pax_gate.main(), 0)

    @patch("pax_gate.subprocess.run")
    def test_malformed_stdin_does_not_crash_and_fails_open(self, run):
        with patch("sys.stdin", io.StringIO("not json")):
            self.assertEqual(pax_gate.main(), 0)
        run.assert_not_called()


if __name__ == "__main__":
    unittest.main()
