"""The tau2 domain's tools, served to LAX as a remote MCP server on loopback.

tau2-bench's orchestrator, not the agent, executes every tool call: the agent
answers with an AssistantMessage carrying tool calls, the orchestrator runs
them against the domain's database and hands the results back in the next
generate_next_message. LAX runs its own tool loop. This bridge joins the two:
LAX calls `mcp_tau2_<tool>`, the call is held here and surfaced as an event,
the agent adapter returns it to tau2 as a tool call, and when tau2's result
arrives the held call is answered with it. Every call is executed, recorded
and scored by tau2 exactly as for its own agents.

Standard library only (Streamable HTTP with JSON responses, no event stream),
so it can be tested without tau2 installed.
"""

from __future__ import annotations

import itertools
import json
import queue
import threading
from dataclasses import dataclass, field
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from typing import Any, Optional

DEFAULT_PROTOCOL_VERSION = "2025-06-18"
SERVER_INFO = {"name": "tau2-bridge", "version": "1"}


@dataclass
class HeldCall:
    """One tools/call waiting for tau2 to execute it."""

    call_id: str
    name: str
    arguments: dict
    done: threading.Event = field(default_factory=threading.Event)
    text: str = ""
    is_error: bool = False


class ToolBridge:
    """An MCP server whose tool calls are answered from outside.

    `events` receives ("call", HeldCall) for every tools/call; whoever reads it
    answers with `resolve(call_id, text, is_error)`. `close()` answers every
    held call with an error, for a conversation that ended first.
    """

    def __init__(self, tools: list[dict], events: Optional[queue.Queue] = None):
        self.tools = tools
        self.events: queue.Queue = events if events is not None else queue.Queue()
        self._held: dict[str, HeldCall] = {}
        self._lock = threading.Lock()
        self._ids = itertools.count(1)
        self._closed = False
        self._server: Optional[ThreadingHTTPServer] = None
        self._thread: Optional[threading.Thread] = None

    @property
    def url(self) -> str:
        assert self._server is not None, "bridge not started"
        host, port = self._server.server_address[:2]
        return f"http://{host}:{port}/mcp"

    def start(self) -> str:
        bridge = self

        class Handler(_Handler):
            owner = bridge

        self._server = ThreadingHTTPServer(("127.0.0.1", 0), Handler)
        self._server.daemon_threads = True
        self._thread = threading.Thread(target=self._server.serve_forever, name="tau2-mcp-bridge", daemon=True)
        self._thread.start()
        return self.url

    def resolve(self, call_id: str, text: str, is_error: bool = False) -> bool:
        with self._lock:
            held = self._held.pop(call_id, None)
        if held is None:
            return False
        held.text, held.is_error = text, is_error
        held.done.set()
        return True

    def close(self, reason: str = "The conversation ended before this call was executed.") -> None:
        with self._lock:
            self._closed = True
            held = list(self._held.values())
            self._held.clear()
        for h in held:
            h.text, h.is_error = reason, True
            h.done.set()
        if self._server is not None:
            self._server.shutdown()
            self._server.server_close()
            self._server = None

    # -- JSON-RPC ---------------------------------------------------------

    def handle(self, msg: Any) -> Optional[dict]:
        """One JSON-RPC message in, its response out (None for a notification)."""
        if not isinstance(msg, dict) or msg.get("jsonrpc") != "2.0" or not isinstance(msg.get("method"), str):
            return _error(None, -32600, "Invalid Request")
        method, rid = msg["method"], msg.get("id")
        if "id" not in msg:
            return None
        params = msg.get("params") if isinstance(msg.get("params"), dict) else {}
        if method == "initialize":
            version = params.get("protocolVersion")
            return _result(rid, {
                "protocolVersion": version if isinstance(version, str) else DEFAULT_PROTOCOL_VERSION,
                "capabilities": {"tools": {"listChanged": False}},
                "serverInfo": SERVER_INFO,
            })
        if method == "ping":
            return _result(rid, {})
        if method == "tools/list":
            return _result(rid, {"tools": self.tools})
        if method == "tools/call":
            return self._call(rid, params)
        return _error(rid, -32601, f"Method not found: {method}")

    def _call(self, rid: Any, params: dict) -> dict:
        name = params.get("name")
        args = params.get("arguments") if isinstance(params.get("arguments"), dict) else {}
        if not any(t["name"] == name for t in self.tools):
            return _error(rid, -32602, f"Unknown tool: {name}")
        held = HeldCall(call_id=f"lax-call-{next(self._ids)}", name=name, arguments=args)
        with self._lock:
            if self._closed:
                return _result(rid, _tool_result("The conversation has ended.", True))
            self._held[held.call_id] = held
        self.events.put(("call", held))
        held.done.wait()
        return _result(rid, _tool_result(held.text, held.is_error))


class _Handler(BaseHTTPRequestHandler):
    owner: ToolBridge
    protocol_version = "HTTP/1.1"

    def log_message(self, *_args: Any) -> None:  # the run's log is tau2's
        pass

    def handle(self) -> None:
        # LAX's server stopping at the end of a simulation resets its open
        # keep-alive connection; that is the connection closing, not an error.
        try:
            super().handle()
        except ConnectionError:
            pass

    def do_POST(self) -> None:
        length = int(self.headers.get("Content-Length") or 0)
        try:
            msg = json.loads(self.rfile.read(length) or b"null")
        except ValueError:
            return self._send(400, _error(None, -32700, "Parse error"))
        if isinstance(msg, list):
            return self._send(400, _error(None, -32600, "Batches are not supported"))
        response = self.owner.handle(msg)
        if response is None:
            return self._send(202, None)
        extra = {"Mcp-Session-Id": "tau2-bridge"} if msg.get("method") == "initialize" else {}
        self._send(200, response, extra)

    def do_GET(self) -> None:  # no server-initiated stream
        self._send(405, None, {"Allow": "POST, DELETE"})

    def do_DELETE(self) -> None:
        self._send(200, None)

    def _send(self, status: int, body: Optional[dict], extra: Optional[dict] = None) -> None:
        data = b"" if body is None else json.dumps(body).encode("utf-8")
        self.send_response(status)
        if body is not None:
            self.send_header("Content-Type", "application/json")
        self.send_header("Content-Length", str(len(data)))
        for k, v in (extra or {}).items():
            self.send_header(k, v)
        self.end_headers()
        self.wfile.write(data)


def _result(rid: Any, result: dict) -> dict:
    return {"jsonrpc": "2.0", "id": rid, "result": result}


def _error(rid: Any, code: int, message: str) -> dict:
    return {"jsonrpc": "2.0", "id": rid, "error": {"code": code, "message": message}}


def _tool_result(text: str, is_error: bool) -> dict:
    return {"content": [{"type": "text", "text": text}], "isError": is_error}


def mcp_tool(name: str, description: str, parameters: dict, read_only: bool) -> dict:
    """A tau2 tool's OpenAI schema as an MCP tool listing entry."""
    return {
        "name": name,
        "description": description,
        "inputSchema": parameters or {"type": "object", "properties": {}},
        "annotations": {"readOnlyHint": read_only},
    }
