"""The names the listener is told to expect (the `stt_vocab` command).

Handler mode sends the names of the open windows and the apps on the machine,
most likely first (src/drive-mode/vocabulary.ts); Whisper gets as many as fit as its `hotwords`. With them,
"switch to Claude Code" stopped coming out "Switch to Clawed Code" (Kokoro
voices, large-v3-turbo, 2026-12-19).

Whisper's prompt holds at most 223 tokens (half its 448-token window; the rest
is the reply). The hotwords and the context (the agent's last reply,
stt_context) share it, so the names get what the context leaves.

The names go in a sentence, not as a bare list: a list of Title Case names
made Whisper Title Case what it heard ("type hello world" came out "Type Hello
World" two times in three) and run words together ("OpenQBittorrent"); in a
sentence that ends in ordinary speech, dictation kept its case and names were
right as often (2026-12-19).
"""
from typing import Callable, List, Sequence

PROMPT_TOKENS = 223
# How long one name may be: a window title is not a name.
NAME_MAX_CHARS = 60
# How many names the server may send; it ranks them, so the tail is the least likely.
VOCAB_MAX_NAMES = 400
# The sentence the names sit in (see above).
HOTWORDS_LEAD = "On this computer: "
HOTWORDS_TAIL = ". okay, so go ahead and do that."


def clean_vocabulary(words: object) -> List[str]:
    """The names as sent, each trimmed, without repeats, in the server's order."""
    if not isinstance(words, list):
        return []
    out: List[str] = []
    seen = set()
    for w in words[:VOCAB_MAX_NAMES]:
        name = " ".join(str(w).split())
        if not name or len(name) > NAME_MAX_CHARS or name.lower() in seen:
            continue
        seen.add(name.lower())
        out.append(name)
    return out


def fit_hotwords(names: Sequence[str], context: str, encode: Callable[[str], List[int]]) -> str:
    """The names, in order, that fit beside `context` in Whisper's prompt, in their
    sentence; "" when none."""
    if not names:
        return ""
    frame = len(encode(" " + HOTWORDS_LEAD + HOTWORDS_TAIL))
    budget = PROMPT_TOKENS - 1 - frame - (len(encode(" " + context.strip())) if context.strip() else 0)
    kept: List[str] = []
    used = 0
    for name in names:
        cost = len(encode(" " + name)) + (1 if kept else 0)  # the ", " before it
        if used + cost > budget:
            continue
        kept.append(name)
        used += cost
    return HOTWORDS_LEAD + ", ".join(kept) + HOTWORDS_TAIL if kept else ""
