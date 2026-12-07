"""`tau2 run` with LAX registered as `--agent lax`.

Run with the Python of a tau2-bench checkout (`uv run --project <tau2 dir>`):

    uv run --project ~/.cache/tau2-bench python eval/tau2-bench/run.py run \
        --domain airline --agent lax --agent-llm qwen \
        --user-llm ollama_chat/qwen3.6:27b --user-llm-args '{"api_base": "http://127.0.0.1:11434", "temperature": 0}' \
        --num-trials 3 --max-concurrency 1

Every other argument is tau2's own. `--judge-llm <litellm model>` (with
`--judge-llm-args <json>`) puts every LLM judge of the run on one model: the
retail domain's NL assertions (tau2 has no flag for that judge, so its default
is replaced here) and, unless `--communicate-judge` is given, the
communication judge. Without it the judges are tau2's OpenAI defaults, which
need OPENAI_API_KEY. Give the LAX run and the baseline (`--agent llm_agent`)
the same user model and the same judge, or their scores are not comparable.
"""

from __future__ import annotations

import json
import sys
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent))


def take_option(argv: list[str], name: str) -> tuple[list[str], str | None]:
    """argv without `name <value>` (or `name=value`), and the value."""
    out, value, i = [], None, 0
    while i < len(argv):
        a = argv[i]
        if a == name and i + 1 < len(argv):
            value = argv[i + 1]
            i += 2
            continue
        if a.startswith(name + "="):
            value = a[len(name) + 1:]
        else:
            out.append(a)
        i += 1
    return out, value


def judge_overrides(argv: list[str]) -> tuple[list[str], dict | None]:
    argv, model = take_option(argv, "--judge-llm")
    argv, raw_args = take_option(argv, "--judge-llm-args")
    if model is None:
        if raw_args is not None:
            raise SystemExit("--judge-llm-args needs --judge-llm")
        return argv, None
    model_args = json.loads(raw_args) if raw_args else {}
    if not isinstance(model_args, dict):
        raise SystemExit("--judge-llm-args must be a JSON object")
    judge = {"model": model, "model_args": model_args}
    if argv[:1] == ["run"] and "--communicate-judge" not in argv and not any(a.startswith("--communicate-judge=") for a in argv):
        argv = argv + ["--communicate-judge", json.dumps(judge)]
    return argv, judge


def main() -> int:
    argv, judge = judge_overrides(sys.argv[1:])
    if judge is not None:
        import tau2.evaluator.evaluator_nl_assertions as nl

        nl.DEFAULT_LLM_NL_ASSERTIONS = judge["model"]
        nl.DEFAULT_LLM_NL_ASSERTIONS_ARGS = judge["model_args"]

    from tau2.registry import registry
    from lax_agent import create_lax_agent

    registry.register_agent_factory(create_lax_agent, "lax")

    from tau2.cli import main as tau2_main

    sys.argv = ["tau2", *argv]
    return tau2_main() or 0


if __name__ == "__main__":
    sys.exit(main())
