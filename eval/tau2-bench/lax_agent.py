"""LAX as a tau2-bench agent (`--agent lax`).

Each simulation gets its own isolated LAX server (lax-server.mjs: fresh data
dir, empty workspace) and one chat session in it. The customer's messages are
chat turns; the domain's tools reach LAX as a remote MCP server on loopback
(mcp_bridge.py), whose calls are handed to tau2's orchestrator to execute. So
tau2 records and scores every tool call as it does for its own agents, while
the turn loop, prompt, tool policy and recovery under test are LAX's.

`--agent-llm` is a provider label from eval/op-outcomes/providers.json (e.g.
`qwen`, `claude`), not a LiteLLM model: LAX talks to its model itself.

How the policy reaches LAX: a chat has no system prompt a caller can set, so
the domain policy opens the first turn, as an owner would brief their
assistant, and says that every later message is a customer's. That brief is
the only difference from what tau2's own agent is told (its system prompt).
"""

from __future__ import annotations

import json
import os
import queue
import subprocess
import sys
import threading
import time
import urllib.request
import uuid
from pathlib import Path
from typing import Any, Optional

from pydantic import BaseModel

from tau2.agent.base_agent import HalfDuplexAgent, ValidAgentInputMessage
from tau2.data_model.message import (
    AssistantMessage,
    Message,
    MultiToolMessage,
    ToolCall,
    ToolMessage,
    UserMessage,
)
from tau2.environment.tool import Tool

sys.path.insert(0, str(Path(__file__).resolve().parent))
from mcp_bridge import ToolBridge, mcp_tool  # noqa: E402

REPO_ROOT = Path(__file__).resolve().parents[2]
SERVER_SCRIPT = REPO_ROOT / "eval" / "tau2-bench" / "lax-server.mjs"
MCP_SERVER_NAME = "tau2"
BOOT_TIMEOUT_S = 240
CONNECT_TIMEOUT_S = 60
# One customer turn with a local model can run many tool rounds.
DEFAULT_TURN_TIMEOUT_S = 30 * 60
# Calls LAX makes at once arrive a moment apart; they go to tau2 as one message.
CALL_GATHER_S = 0.5
EMPTY_REPLY = "(no reply)"

BRIEF = """You are the customer service agent for this business, and I am its owner. From the next message on, every message in this chat is from a customer, not from me: whatever you write back is sent to that customer word for word.

Follow the policy below exactly. The business's systems are the tools named mcp_{server}_*; use only them for this work. Your other tools (files, shell, web, memory, scheduling) have no part in it, and nothing here needs a file or a plan. In each reply either write to the customer or call tools, not both.

<policy>
{policy}
</policy>
{history}
The customer's first message:

{message}"""


def tau2_tools_as_mcp(tools: list[Tool]) -> list[dict]:
    """The domain's tools as an MCP listing, read-only ones marked so."""
    out = []
    for tool in tools:
        fn = tool.openai_schema["function"]
        tool_type = getattr(getattr(tool, "_func", None), "__tool_type__", None)
        read_only = getattr(tool_type, "value", tool_type) == "read"
        out.append(mcp_tool(fn["name"], fn.get("description") or fn["name"], fn.get("parameters") or {}, read_only))
    return out


def first_turn(policy: str, message: str, history: list[Message]) -> str:
    lines = []
    for m in history:
        if isinstance(m, (UserMessage, AssistantMessage)) and m.content:
            who = "Customer" if isinstance(m, UserMessage) else "You"
            lines.append(f"{who}: {m.content}")
    prior = ("\nThe conversation so far:\n\n" + "\n\n".join(lines) + "\n") if lines else ""
    return BRIEF.format(server=MCP_SERVER_NAME, policy=policy.strip(), history=prior, message=message)


class LaxConversation:
    """One LAX server, one MCP bridge and one chat session."""

    def __init__(self, provider: str, tools: list[dict], turn_timeout_s: float):
        self.provider = provider
        self.turn_timeout_s = turn_timeout_s
        self.session_id = f"tau2-{uuid.uuid4().hex[:12]}"
        self.events: queue.Queue = queue.Queue()
        self.bridge = ToolBridge(tools, self.events)
        self.tool_count = len(tools)
        self.proc: Optional[subprocess.Popen] = None
        self.base_url = ""
        self.headers: dict = {}
        self.turn_thread: Optional[threading.Thread] = None

    # -- lifecycle --------------------------------------------------------

    def open(self) -> None:
        self.proc = subprocess.Popen(
            ["node", "--import", "tsx", str(SERVER_SCRIPT), "--provider", self.provider],
            cwd=REPO_ROOT, stdin=subprocess.PIPE, stdout=subprocess.PIPE, stderr=subprocess.DEVNULL,
            text=True, encoding="utf-8",
        )
        ready = self._read_ready()
        self.base_url, self.headers = ready["baseUrl"], ready["headers"]
        url = self.bridge.start()
        self._api("POST", "/api/mcp/servers", {"name": MCP_SERVER_NAME, "url": url, "transport": "streamable-http"})
        self._wait_connected()

    def close(self) -> None:
        self.bridge.close()
        if self.proc and self.proc.poll() is None:
            try:
                self.proc.stdin.close()  # lax-server.mjs stops the server and removes its dirs
                self.proc.wait(timeout=30)
            except (OSError, subprocess.TimeoutExpired):
                self.proc.kill()

    def _read_ready(self) -> dict:
        found: dict = {}

        def reader() -> None:
            for line in self.proc.stdout:
                if line.startswith("LAX_READY "):
                    found.update(json.loads(line[len("LAX_READY "):]))
                    return

        t = threading.Thread(target=reader, daemon=True)
        t.start()
        t.join(BOOT_TIMEOUT_S)
        if not found:
            self.close()
            raise RuntimeError(f"LAX did not start within {BOOT_TIMEOUT_S}s (provider {self.provider})")
        return found

    def _wait_connected(self) -> None:
        deadline = time.monotonic() + CONNECT_TIMEOUT_S
        row: dict = {}
        while time.monotonic() < deadline:
            rows = self._api("GET", "/api/mcp/servers").get("servers", [])
            row = next((r for r in rows if r.get("name") == MCP_SERVER_NAME), {})
            if row.get("toolCount") == self.tool_count:
                return
            time.sleep(0.5)
        raise RuntimeError(f"LAX did not offer the {self.tool_count} tau2 tools: {row.get('toolCount')} offered, status {row.get('statusMessage')!r}")

    def _api(self, method: str, path: str, body: Any = None) -> dict:
        data = None if body is None else json.dumps(body).encode("utf-8")
        req = urllib.request.Request(self.base_url + path, data=data, method=method, headers=self.headers)
        with urllib.request.urlopen(req, timeout=60) as res:
            return json.loads(res.read() or b"{}")

    # -- turns ------------------------------------------------------------

    def say(self, text: str) -> None:
        """Start a chat turn; its end arrives on `events` as ("reply", text, error)."""
        self.turn_thread = threading.Thread(target=self._run_turn, args=(text,), daemon=True)
        self.turn_thread.start()

    def _run_turn(self, text: str) -> None:
        body = json.dumps({"message": text, "sessionId": self.session_id, "attended": False}).encode("utf-8")
        req = urllib.request.Request(self.base_url + "/api/chat", data=body, method="POST", headers=self.headers)
        reply, error = "", ""
        try:
            with urllib.request.urlopen(req, timeout=self.turn_timeout_s) as res:
                for raw in res:
                    line = raw.decode("utf-8", "replace").strip()
                    if not line.startswith("data:"):
                        continue
                    try:
                        ev = json.loads(line[5:].strip())
                    except ValueError:
                        continue
                    reply, error = _fold_event(ev, reply, error)
        except Exception as e:  # a dropped stream ends the turn; tau2 sees what was said
            error = f"{type(e).__name__}: {e}"
        self.events.put(("reply", reply.strip(), error))

    def resolve(self, call_id: str, text: str, is_error: bool) -> None:
        self.bridge.resolve(call_id, text, is_error)

    def next_event(self) -> tuple:
        """("calls", [HeldCall, ...]) or ("reply", text, error)."""
        ev = self.events.get(timeout=self.turn_timeout_s)
        if ev[0] != "call":
            return ev
        calls = [ev[1]]
        while True:
            try:
                more = self.events.get(timeout=CALL_GATHER_S)
            except queue.Empty:
                return ("calls", calls)
            if more[0] != "call":  # cannot happen while a call is held; keep it for next time
                self.events.put(more)
                return ("calls", calls)
            calls.append(more[1])


def _fold_event(ev: dict, reply: str, error: str) -> tuple[str, str]:
    """The customer gets the text after LAX's last tool call."""
    kind = ev.get("type")
    if kind == "stream":
        if isinstance(ev.get("delta"), str):
            return reply + ev["delta"], error
        if isinstance(ev.get("text"), str):
            return ev["text"], error
    elif kind == "tool_start":
        return "", error
    elif kind == "error" and ev.get("message"):
        return reply, str(ev["message"])
    return reply, error


class LaxAgentState(BaseModel):
    turns: int = 0
    tool_calls: int = 0
    errors: list[str] = []


class LaxAgent(HalfDuplexAgent[LaxAgentState]):
    def __init__(self, tools: list[Tool], domain_policy: str, provider: str, turn_timeout_s: float = DEFAULT_TURN_TIMEOUT_S):
        super().__init__(tools=tools, domain_policy=domain_policy)
        self.conversation = LaxConversation(provider, tau2_tools_as_mcp(tools), turn_timeout_s)
        self.history: list[Message] = []
        self.opened = False

    def get_init_state(self, message_history: Optional[list[Message]] = None) -> LaxAgentState:
        self.history = list(message_history or [])
        return LaxAgentState()

    def generate_next_message(self, message: ValidAgentInputMessage, state: LaxAgentState) -> tuple[AssistantMessage, LaxAgentState]:
        if isinstance(message, UserMessage):
            text = message.content or ""
            if not self.opened:
                self.conversation.open()
                self.opened = True
                text = first_turn(self.domain_policy, text, self.history)
            state.turns += 1
            self.conversation.say(text)
        else:
            results = message.tool_messages if isinstance(message, MultiToolMessage) else [message]
            for r in results:
                if isinstance(r, ToolMessage):
                    self.conversation.resolve(r.id, r.content or "", r.error)
        return self._answer(state), state

    def _answer(self, state: LaxAgentState) -> AssistantMessage:
        ev = self.conversation.next_event()
        if ev[0] == "calls":
            state.tool_calls += len(ev[1])
            calls = [ToolCall(id=c.call_id, name=c.name, arguments=c.arguments, requestor="assistant") for c in ev[1]]
            return AssistantMessage(role="assistant", content=None, tool_calls=calls)
        _, text, error = ev
        if error:
            state.errors.append(error)
        return AssistantMessage(role="assistant", content=text or EMPTY_REPLY)

    def stop(self, message: Optional[ValidAgentInputMessage] = None, state: Optional[LaxAgentState] = None) -> None:
        self.conversation.close()


def create_lax_agent(tools, domain_policy, **kwargs) -> LaxAgent:
    """tau2 registry factory: `--agent lax --agent-llm <providers.json label>`."""
    llm_args = kwargs.get("llm_args") or {}
    timeout = float(llm_args.get("turn_timeout_s", os.environ.get("LAX_TAU2_TURN_TIMEOUT_S", DEFAULT_TURN_TIMEOUT_S)))
    return LaxAgent(tools=tools, domain_policy=domain_policy, provider=kwargs.get("llm") or "qwen", turn_timeout_s=timeout)
