# τ²-bench with LAX

Runs LAX on [τ²-bench](https://github.com/sierra-research/tau2-bench)
(Sierra), the standard benchmark for an agent that talks to a person over
many turns, works through a domain's tools, and must follow a written policy
while doing it (airline, retail, telecom). A simulated customer, played by a
model, talks to the agent. Each task is scored on the final state of the
domain's database and, depending on the domain, on what the agent told the
customer.

What it measures that LAX's other evals don't:

- **Reliability over repeats.** pass^k: did the agent solve the task on
  every one of k tries, not just once. A harness that wins a task one run and
  loses it the next shows up here.
- **Policy-following across a conversation.** The agent must check identity,
  refuse what the policy forbids, and confirm before it acts, with a person
  who changes their mind halfway through.
- **Tool use against someone else's tools.** The domain's tools reach LAX
  the way a user's MCP server does, through LAX's MCP client, tool pinning,
  schema screen, tool policy and the security kernel's checks on every call.

## How LAX is connected

| File | What it does |
|---|---|
| `run.py` | `tau2 run` with LAX registered as `--agent lax`. Every other argument is τ²'s own. Adds `--judge-llm` to put every LLM judge of the run on one model. |
| `lax_agent.py` | The τ² agent. One isolated LAX server and one chat session per simulation; the customer's messages are chat turns. |
| `mcp_bridge.py` | The domain's tools as a remote MCP server on loopback. A call from LAX is held, handed to τ²'s orchestrator to execute, and answered with τ²'s result. Standard library only. |
| `lax_stream.py` | Reads a LAX turn's event stream: the customer gets the text after LAX's last tool call; a turn's `stopped` and `error` reasons are saved with the reply (`raw_data.lax_error`), so a reply LAX ended without text says why. |
| `lax-server.mjs` | Starts the isolated LAX server for one simulation (`eval/op-outcomes/isolated.mjs`: fresh data dir, empty workspace) and stops it, removing its temp dirs, when the simulation ends. |
| `test_bridge.py` | Tests for the bridge and `run.py`'s options, runnable without τ² or LAX. |

τ²'s orchestrator executes every tool call, as it does for its own agents:
when LAX calls `mcp_tau2_<tool>`, the adapter returns that call to τ² as the
agent's message, τ² runs it against the domain's database, and the result
goes back to LAX as the MCP tool's answer. Calls LAX makes at once go to τ²
as one message. So τ² records and scores every call the same way for every
agent, while the turn loop, prompt, tool policy and recovery are LAX's.

Two differences from τ²'s own agent, both from how LAX is used:

- **Where the policy goes.** A LAX chat has no system prompt a caller can
  set, so the domain policy opens the first turn, as an owner would brief
  their assistant, and that turn says every later message is a customer's
  (`BRIEF` in `lax_agent.py`). τ²'s agent gets the same policy as its system
  prompt.
- **What else is loaded.** LAX keeps its own tools (files, shell, web,
  memory) beside the domain's. The brief says they have no part in the work.

Each simulation starts from a fresh data dir, so nothing LAX remembers from
one conversation reaches the next. `--agent-llm` names a provider label from
`eval/op-outcomes/providers.json` (`qwen`, `claude`, `codex62`, ...), not a
LiteLLM model: LAX talks to its model itself, with the provider credential
read in place the way every isolated rig reads it.

## Setup

1. τ²-bench (Python 3.12 or 3.13), outside the repo:

   ```
   git clone https://github.com/sierra-research/tau2-bench ~/.cache/tau2-bench
   uv sync --project ~/.cache/tau2-bench
   ```

2. LAX built in this checkout (`npm ci`, `npm run build`): the isolated
   server boots `dist/` and refuses one older than the source.

## Run it

A local model plays the customer and judges; no API key is needed. On one
GPU, run one simulation at a time (`--max-concurrency 1`). From the repo root:

```
uv run --project ~/.cache/tau2-bench python eval/tau2-bench/run.py run \
  --domain airline --agent lax --agent-llm qwen \
  --user-llm ollama_chat/qwen3.6:27b \
  --user-llm-args '{"api_base": "http://127.0.0.1:11434", "temperature": 0}' \
  --judge-llm ollama_chat/qwen3.6:27b \
  --judge-llm-args '{"api_base": "http://127.0.0.1:11434", "temperature": 0}' \
  --num-trials 3 --max-concurrency 1 --save-to lax-qwen-airline
```

Then the same command with `--agent llm_agent --agent-llm ollama_chat/qwen3.6:27b`
(plus `--agent-llm-args` with the same `api_base`) and another `--save-to`:
τ²'s own agent on the same model. That pair is the comparison that says
something about the harness; LAX alone mostly measures the model.

- Results: `data/simulations/<save-to>/results.json` under the τ² checkout.
  `uv run --project ~/.cache/tau2-bench tau2 view` reads them.
- `--num-tasks 5` or `--task-ids ...` for a smoke run first.
- On Windows, set `PYTHONUTF8=1`: τ² prints `τ` and box characters, which
  the console's default code page cannot encode.
- `LAX_TAU2_TURN_TIMEOUT_S` (default 1800) caps one customer turn.
- Retail's NL assertions and airline's communication check are scored by an
  LLM judge. Without `--judge-llm` they use τ²'s OpenAI defaults and need
  `OPENAI_API_KEY`. Give both arms the same user model and the same judge,
  or their scores are not comparable.
- A simulated customer is a model too, and a weak one makes noise in both
  arms. Report the user model with every score, and compare arms only on the
  same tasks with the same number of trials.

## Tests

```
python -m unittest discover -s eval/tau2-bench -p "test_*.py"
```
