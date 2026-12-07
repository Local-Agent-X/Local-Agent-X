"""Tests for the parts of the tau2 adapter that run without tau2 or LAX.

    python -m unittest discover -s eval/tau2-bench -p "test_*.py"
"""

from __future__ import annotations

import json
import queue
import threading
import unittest
import urllib.error
import urllib.request

from lax_stream import fold_event
from mcp_bridge import ToolBridge, mcp_tool
from run import judge_overrides


def fold(events: list[dict]) -> tuple[str, str]:
    reply, error = "", ""
    for ev in events:
        reply, error = fold_event(ev, reply, error)
    return reply, error


class StreamTest(unittest.TestCase):
    def test_the_customer_gets_the_text_after_the_last_tool_call(self) -> None:
        events = [{"type": "stream", "delta": "Let me check. "}, {"type": "tool_start", "toolName": "mcp_tau2_x"},
                  {"type": "stream", "delta": "Your flight "}, {"type": "stream", "delta": "is booked."}, {"type": "done"}]
        self.assertEqual(fold(events), ("Your flight is booked.", ""))

    def test_a_replace_event_replaces_the_text(self) -> None:
        self.assertEqual(fold([{"type": "stream", "delta": "draft"}, {"type": "stream", "replace": True, "text": "final"}])[0], "final")

    def test_a_turn_that_stops_says_why(self) -> None:
        events = [{"type": "tool_start", "toolName": "mcp_tau2_x"}, {"type": "stopped", "reason": "loop_guard"}]
        self.assertEqual(fold(events), ("", "stopped: loop_guard"))

    def test_errors_and_a_stop_are_all_kept(self) -> None:
        _, error = fold([{"type": "error", "message": "model timed out"}, {"type": "stopped", "reason": "aborted"}])
        self.assertEqual(error, "model timed out; stopped: aborted")


def rpc(url: str, method: str, params: dict | None = None, rid: int | None = 1) -> tuple[int, dict | None]:
    msg = {"jsonrpc": "2.0", "method": method, **({"params": params} if params is not None else {})}
    if rid is not None:
        msg["id"] = rid
    req = urllib.request.Request(url, data=json.dumps(msg).encode(), method="POST",
                                 headers={"Content-Type": "application/json", "Accept": "application/json, text/event-stream"})
    with urllib.request.urlopen(req, timeout=10) as res:
        body = res.read()
        return res.status, (json.loads(body) if body else None)


TOOLS = [
    mcp_tool("get_user_details", "Get a user's details.", {"type": "object", "properties": {"user_id": {"type": "string"}}, "required": ["user_id"]}, True),
    mcp_tool("cancel_reservation", "Cancel a reservation.", {"type": "object", "properties": {"reservation_id": {"type": "string"}}}, False),
]


class BridgeTest(unittest.TestCase):
    def setUp(self) -> None:
        self.events: queue.Queue = queue.Queue()
        self.bridge = ToolBridge(TOOLS, self.events)
        self.url = self.bridge.start()

    def tearDown(self) -> None:
        self.bridge.close()

    def test_initialize_echoes_the_clients_protocol_version(self) -> None:
        status, body = rpc(self.url, "initialize", {"protocolVersion": "2025-03-26", "capabilities": {}, "clientInfo": {"name": "t", "version": "0"}})
        self.assertEqual(status, 200)
        self.assertEqual(body["result"]["protocolVersion"], "2025-03-26")
        self.assertIn("tools", body["result"]["capabilities"])

    def test_notification_is_accepted_without_a_body(self) -> None:
        status, body = rpc(self.url, "notifications/initialized", rid=None)
        self.assertEqual((status, body), (202, None))

    def test_lists_the_domain_tools_with_read_only_marks(self) -> None:
        _, body = rpc(self.url, "tools/list", {})
        tools = {t["name"]: t for t in body["result"]["tools"]}
        self.assertEqual(set(tools), {"get_user_details", "cancel_reservation"})
        self.assertTrue(tools["get_user_details"]["annotations"]["readOnlyHint"])
        self.assertFalse(tools["cancel_reservation"]["annotations"]["readOnlyHint"])

    def test_a_call_is_held_until_tau2_answers_it(self) -> None:
        answer: dict = {}

        def caller() -> None:
            answer.update(rpc(self.url, "tools/call", {"name": "get_user_details", "arguments": {"user_id": "u1"}})[1])

        t = threading.Thread(target=caller)
        t.start()
        kind, held = self.events.get(timeout=5)
        self.assertEqual((kind, held.name, held.arguments), ("call", "get_user_details", {"user_id": "u1"}))
        self.assertTrue(t.is_alive(), "the call must wait for tau2's result")
        self.assertTrue(self.bridge.resolve(held.call_id, '{"name": "Ada"}'))
        t.join(5)
        self.assertEqual(answer["result"], {"content": [{"type": "text", "text": '{"name": "Ada"}'}], "isError": False})

    def test_an_error_result_reaches_lax_as_a_tool_error(self) -> None:
        answer: dict = {}
        t = threading.Thread(target=lambda: answer.update(rpc(self.url, "tools/call", {"name": "cancel_reservation", "arguments": {}})[1]))
        t.start()
        _, held = self.events.get(timeout=5)
        self.bridge.resolve(held.call_id, "Error: reservation not found", is_error=True)
        t.join(5)
        self.assertTrue(answer["result"]["isError"])

    def test_closing_releases_a_held_call(self) -> None:
        answer: dict = {}
        t = threading.Thread(target=lambda: answer.update(rpc(self.url, "tools/call", {"name": "cancel_reservation", "arguments": {}})[1]))
        t.start()
        self.events.get(timeout=5)
        self.bridge.close()
        t.join(5)
        self.assertFalse(t.is_alive())
        self.assertTrue(answer["result"]["isError"])

    def test_unknown_tool_is_refused_without_reaching_tau2(self) -> None:
        _, body = rpc(self.url, "tools/call", {"name": "rm_rf", "arguments": {}})
        self.assertEqual(body["error"]["code"], -32602)
        self.assertTrue(self.events.empty())

    def test_get_has_no_event_stream(self) -> None:
        with self.assertRaises(urllib.error.HTTPError) as cm:
            urllib.request.urlopen(self.url, timeout=5)
        self.assertEqual(cm.exception.code, 405)


class JudgeOverrideTest(unittest.TestCase):
    def test_no_judge_leaves_argv_alone(self) -> None:
        self.assertEqual(judge_overrides(["run", "--domain", "airline"]), (["run", "--domain", "airline"], None))

    def test_judge_sets_the_communication_judge_too(self) -> None:
        argv, judge = judge_overrides(["run", "--judge-llm", "ollama_chat/q", "--judge-llm-args", '{"temperature": 0}'])
        self.assertEqual(judge, {"model": "ollama_chat/q", "model_args": {"temperature": 0}})
        self.assertEqual(argv[:1], ["run"])
        self.assertEqual(json.loads(argv[argv.index("--communicate-judge") + 1]), judge)

    def test_an_explicit_communication_judge_wins(self) -> None:
        argv, _ = judge_overrides(["run", "--judge-llm=m", "--communicate-judge", "{}"])
        self.assertEqual(argv.count("--communicate-judge"), 1)

    def test_judge_args_without_a_judge_is_an_error(self) -> None:
        with self.assertRaises(SystemExit):
            judge_overrides(["run", "--judge-llm-args", "{}"])


if __name__ == "__main__":
    unittest.main()
