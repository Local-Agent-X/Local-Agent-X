"""The listener's vocabulary (stt_vocab) fits Whisper's prompt beside the context.

Runs the sidecar's real vocabulary code with a stand-in tokenizer (one token a
character, so sizes are exact) and the transcribe call stubbed (no model, no
GPU). Prints one line per check and exits 0 when every check holds, 1
otherwise. Driven by src/voice/sidecar-vocabulary.test.ts with the voice
venv's Python.
"""
import os
import sys

sys.path.insert(0, os.path.join(os.path.dirname(os.path.abspath(__file__)), "..", ".."))
from voice._server import models  # noqa: E402
from voice._server.vocabulary import HOTWORDS_LEAD, HOTWORDS_TAIL, PROMPT_TOKENS, clean_vocabulary, fit_hotwords  # noqa: E402

failures = []


def check(name, ok):
    print(("ok " if ok else "FAIL ") + name)
    if not ok:
        failures.append(name)


def chars(text):
    return list(range(len(text)))


check("cleans: trims, drops repeats and long titles, keeps order",
      clean_vocabulary(["  Claude   Code ", "claude code", "x" * 61, "", "qBittorrent"]) == ["Claude Code", "qBittorrent"])
check("cleans: anything but a list is no names", clean_vocabulary("Discord") == [])


def names_in(hot):
    return hot[len(HOTWORDS_LEAD):-len(HOTWORDS_TAIL)] if hot else ""


check("fits: every name when there is room, in its sentence",
      fit_hotwords(["Trae", "WinZip"], "", chars) == HOTWORDS_LEAD + "Trae, WinZip" + HOTWORDS_TAIL)
check("fits: none sent, no hotwords", fit_hotwords([], "anything", chars) == "")

names = ["n%03d" % i for i in range(200)]  # " n000" is 5 tokens, 6 with its comma
hot = fit_hotwords(names, "", chars)
check("fits: within the prompt", len(" " + hot) <= PROMPT_TOKENS - 1)
check("fits: likeliest first", names_in(hot).startswith("n000, n001"))

context = "y" * 150
hot_ctx = fit_hotwords(names, context, chars)
check("fits: the context's share comes off", len(" " + hot_ctx) + len(" " + context) <= PROMPT_TOKENS - 1)
check("fits: fewer names beside a context", len(hot_ctx) < len(hot))
check("fits: a long name skipped, a short one after it kept",
      names_in(fit_hotwords(["a" * 50, "Trae"], "z" * 130, chars)) == "Trae")
check("fits: no room, no sentence", fit_hotwords(["Trae"], "z" * 220, chars) == "")


class FakeTokenizer:
    class Enc:
        def __init__(self, ids):
            self.ids = ids

    def encode(self, text, add_special_tokens=True):
        return FakeTokenizer.Enc(chars(text))


class FakeModel:
    hf_tokenizer = FakeTokenizer()

    def __init__(self):
        self.calls = []

    def transcribe(self, samples, **kw):
        self.calls.append(kw)
        return [], None


fake = FakeModel()
models._load_stt = lambda: fake
models._transcribe(None, "last reply", 5, ["Claude Code", "Trae"])
models._transcribe(None, None, 1, [])
check("transcribe: the names go to Whisper as hotwords", names_in(fake.calls[0].get("hotwords")) == "Claude Code, Trae")
check("transcribe: the context still goes as its prompt", fake.calls[0].get("initial_prompt") == "last reply")
check("transcribe: no names, no hotwords", fake.calls[1].get("hotwords") is None)

sys.exit(1 if failures else 0)
