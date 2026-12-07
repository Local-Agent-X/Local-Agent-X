"""Reading one LAX chat turn's event stream (POST /api/chat, `data:` lines).

The customer gets the text after LAX's last tool call. A turn that ends with
no text says why only in its `stopped` or `error` events, so those are kept
and recorded beside the reply. Standard library only, tested without tau2.
"""

from __future__ import annotations


def fold_event(ev: dict, reply: str, error: str) -> tuple[str, str]:
    """The reply and error so far, after one event."""
    kind = ev.get("type")
    if kind == "stream":
        if isinstance(ev.get("delta"), str):
            return reply + ev["delta"], error
        if isinstance(ev.get("text"), str):
            return ev["text"], error
    elif kind == "tool_start":
        return "", error
    elif kind == "error" and ev.get("message"):
        return reply, _join(error, str(ev["message"]))
    elif kind == "stopped":
        return reply, _join(error, f"stopped: {ev.get('reason') or 'no reason given'}")
    return reply, error


def _join(error: str, more: str) -> str:
    return f"{error}; {more}" if error else more
