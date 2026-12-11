""""Keep voice ready" holds the sidecar's listening model with no call open.

Runs the sidecar's real keep / acquire / release logic with the model load and
unload stubbed out (no model, no GPU). Prints one line per check and exits 0
when every check holds, 1 otherwise. Driven by src/voice/sidecar-stt-keep.test.ts
with the voice venv's Python.

2026-12-10: every call loaded faster-whisper large-v3-turbo first (6-7 s on an
RTX 5090) before the caller could talk; a second call within ten minutes was
ready in 60 ms.
"""
import asyncio
import os
import sys

os.environ["LAX_STT_IDLE_UNLOAD_S"] = "0.05"
sys.path.insert(0, os.path.join(os.path.dirname(os.path.abspath(__file__)), "..", ".."))
from voice import server as srv  # noqa: E402
from voice._server import models  # noqa: E402

loads = []
unloads = []


def fake_load():
    loads.append(1)
    models._stt = object()
    return models._stt


def fake_unload():
    unloads.append(1)
    models._stt = None


srv._load_stt = fake_load
models._unload_stt = fake_unload

failures = []


def check(name, ok):
    print(f"{'ok  ' if ok else 'FAIL'} {name}")
    if not ok:
        failures.append(name)


async def main() -> int:
    await srv._set_keep_stt(True)
    check("on with no call loads the model", models._stt is not None and len(loads) == 1)

    await srv._set_keep_stt(True)
    check("on again does not load twice", len(loads) == 1)

    await srv._acquire_stt()
    await srv._release_stt()
    await asyncio.sleep(0.2)
    check("a call ending while kept leaves it loaded", models._stt is not None and not unloads)

    await srv._set_keep_stt(False)
    check("off with no call frees it now", models._stt is None and len(unloads) == 1)

    await srv._set_keep_stt(True)
    await srv._acquire_stt()
    await srv._set_keep_stt(False)
    check("off during a call keeps it for that call", models._stt is not None and len(unloads) == 1)
    await srv._release_stt()
    await asyncio.sleep(0.2)
    check("the call ending then frees it after the idle wait", models._stt is None and len(unloads) == 2)

    await srv._acquire_stt()
    await srv._release_stt()
    await asyncio.sleep(0.2)
    check("not kept: a call's model unloads after the idle wait", models._stt is None and len(unloads) == 3)

    return 1 if failures else 0


if __name__ == "__main__":
    sys.exit(asyncio.run(main()))
