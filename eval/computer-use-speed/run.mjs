// Computer-use speed baseline: the same small desktop tasks, driven through an
// isolated LAX server on each provider, timed per task and per model round.
//
// It drives the REAL mouse and keyboard of this machine (Windows). Nobody may
// use the PC while it runs: a click elsewhere sends the agent's keystrokes to
// the wrong window. The panic hotkey (Ctrl+Shift+\) stops it.
//
// Run from a checkout that has node_modules and a current dist (the isolated
// server boots dist/index.js and refuses a stale one):
//   cd <lax checkout>
//   npx tsx <this file> --targets claude,codex,grok --tasks all --reps 3
// LAX_REPO points at that checkout when this file lives in another worktree.
import { execFile, execFileSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, readdirSync, statSync, writeFileSync } from "node:fs";
import { freemem, tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));
const repoRoot = process.env.LAX_REPO ?? join(here, "..", "..");
const { startIsolatedServer } = await import(pathToFileURL(join(repoRoot, "eval", "op-outcomes", "isolated.mjs")).href);
const { readOps, emittedToolCalls } = await import(pathToFileURL(join(repoRoot, "eval", "op-outcomes", "op-store.mjs")).href);
const { lazyTensorRanges, modelBlobs, warmRanges } = await import(pathToFileURL(join(here, "warm-lazy-tensors.mjs")).href);
const { closingAnswerOf } = await import(pathToFileURL(join(repoRoot, "src", "tools", "wrap-up.ts")).href);

/** The model each provider runs, with the product's own tool membership (no override). */
const TARGETS = {
  claude: { provider: "anthropic", model: "claude-opus-5-5" },
  codex: { provider: "codex", model: "gpt-6.2-sol" },
  grok: { provider: "xai", model: "grok-4.7" },
  qwen4: { provider: "local", model: "qwen4:35b-a3b-q4_K_M" },
};

const TASK_TIMEOUT_MS = 8 * 60_000;
/**
 * The tasks are about driving the desktop, and the run is on the owner's real
 * machine, so the shell and process tools are refused: a model acts through
 * the mouse, the keyboard and screenshots. Without this, qwen4 spent a
 * Calculator task on PowerShell, force-closed Calculator over and over and
 * wrote a script to reset its app package before the run was stopped
 * (2026-12-17). Merged with the product's default rules (tool-policy
 * mergeWithDefaults); a refused call is counted in blockedCalls.
 */
const RIG_POLICY_RULES = [
  { id: "cu-rig-no-shell", tool: "bash", decision: "deny", priority: 1000, reason: "This test acts through the mouse, keyboard and screen only. The shell is off." },
  { id: "cu-rig-no-process", tool: "process_*", decision: "deny", priority: 1000, reason: "This test acts through the mouse, keyboard and screen only. Starting processes is off." },
];
/** Apps a task may open; windows of these started during a task are closed after it. */
const APP_PROCESSES = ["notepad", "CalculatorApp", "SystemSettings"];

function ps(script) {
  // Get-Process exits 1 when any named process is absent, even with
  // SilentlyContinue; only the output matters here.
  return execFileSync("powershell.exe", ["-NoProfile", "-NonInteractive", "-Command", `${script}; exit 0`], { encoding: "utf8", windowsHide: true }).trim();
}

function appPids() {
  const out = ps(`Get-Process ${APP_PROCESSES.join(",")} -ErrorAction SilentlyContinue | ForEach-Object { $_.Id }`);
  return new Set(out.split(/\s+/).filter(Boolean).map(Number));
}

function displayResolutions() {
  const out = ps("Add-Type -AssemblyName System.Windows.Forms; [System.Windows.Forms.Screen]::AllScreens | ForEach-Object { \"$($_.Bounds.Width)x$($_.Bounds.Height)\" }");
  return out.split(/\s+/).filter(Boolean);
}

/** Close what a task opened: new app processes, and Explorer windows on the task's folder. */
function cleanUp(before, dir) {
  for (const pid of appPids()) if (!before.has(pid)) { try { ps(`Stop-Process -Id ${pid} -Force`); } catch { /* already gone */ } }
  const escaped = dir.replace(/'/g, "''");
  try {
    ps(`(New-Object -ComObject Shell.Application).Windows() | Where-Object { $_.Document -and $_.Document.Folder.Self.Path -like '${escaped}*' } | ForEach-Object { $_.Quit() }`);
  } catch { /* no such windows */ }
}

const TASKS = {
  notepad: {
    prompt: (d) => `On my computer, using the mouse and keyboard: open Notepad, type exactly "Skydive baseline OK", and save the file as ${join(d, "note.txt")}. Then close Notepad.`,
    check: (d) => {
      const f = join(d, "note.txt");
      return existsSync(f) && readFileSync(f, "utf8").includes("Skydive baseline OK") ? null : "note.txt missing or wrong text";
    },
  },
  calculator: {
    prompt: () => "On my computer, using the mouse and keyboard: open the Windows Calculator app, use it to compute 1234 × 56, read the result off the Calculator display, and tell me the number. Then close Calculator.",
    check: (_d, reply) => (/69,?104/.test(reply) ? null : "reply has no 69104"),
  },
  explorer: {
    prompt: (d) => `On my computer, using File Explorer with the mouse and keyboard (not a shell or file tool): go to the folder ${d} and create a new folder there named skydive-test. Then close the Explorer window.`,
    check: (d) => (existsSync(join(d, "skydive-test")) ? null : "folder skydive-test not created"),
  },
  settings: {
    prompt: () => "On my computer, using the mouse and keyboard: open Windows Settings, go to System > Display, and tell me the display resolution it shows. Then close Settings.",
    check: (_d, reply) => {
      const flat = reply.replace(/\s*[×x]\s*/g, "x").replace(/,/g, "");
      return displayResolutions().some((r) => flat.includes(r)) ? null : `reply names none of ${displayResolutions().join(", ")}`;
    },
  },
};

async function answerApproval(server, approvalId) {
  const token = String(server.headers.Authorization).replace(/^Bearer\s+/i, "");
  await new Promise((resolve) => {
    const ws = new WebSocket(`${server.baseUrl.replace(/^http/, "ws")}/ws/chat?token=${encodeURIComponent(token)}`);
    const done = () => { try { ws.close(); } catch { /* closed */ } resolve(); };
    ws.addEventListener("open", () => { ws.send(JSON.stringify({ type: "approval_response", approvalId, approved: true })); setTimeout(done, 250); });
    ws.addEventListener("error", done);
    setTimeout(done, 5_000);
  });
}

/** One chat turn over SSE; every approval card is approved (and counted). */
async function chatTurn(server, message) {
  const out = { text: "", error: "", approvals: [] };
  const ac = new AbortController();
  const timer = setTimeout(() => ac.abort(), TASK_TIMEOUT_MS);
  try {
    const res = await fetch(`${server.baseUrl}/api/chat`, {
      method: "POST", headers: server.headers, signal: ac.signal,
      body: JSON.stringify({ message, sessionId: `cu-speed-${Date.now()}` }),
    });
    if (!res.ok) { out.error = `HTTP ${res.status}`; return out; }
    let buf = "";
    for await (const chunk of res.body) {
      buf += Buffer.from(chunk).toString("utf8");
      let i;
      while ((i = buf.indexOf("\n")) >= 0) {
        const line = buf.slice(0, i); buf = buf.slice(i + 1);
        if (!line.startsWith("data:")) continue;
        let ev; try { ev = JSON.parse(line.slice(5).trim()); } catch { continue; }
        if (ev.type === "stream") {
          if (typeof ev.delta === "string") out.text += ev.delta;
          else if (typeof ev.text === "string") out.text = ev.text;
        } else if (closingAnswerOf(ev)) {
          out.text += `\n${closingAnswerOf(ev)}`;
        } else if (ev.type === "approval_requested" && ev.approvalId) {
          out.approvals.push(ev.toolName);
          await answerApproval(server, ev.approvalId);
        } else if (ev.type === "error" && ev.message) out.error = ev.message;
      }
    }
  } catch (e) {
    out.error = e.name === "AbortError" ? `task timeout ${TASK_TIMEOUT_MS / 1000}s` : e.message;
  } finally { clearTimeout(timer); }
  return out;
}

/** Per model round: how long the model took, how long its tools took, prompt size. */
function roundsOf(dataDir) {
  const rounds = [];
  for (const { dir, op } of readOps(dataDir)) {
    if (op.type !== "chat_turn") continue;
    const turnsDir = join(dir, "op-turns");
    if (!existsSync(turnsDir)) continue;
    const files = readdirSync(turnsDir).sort((a, b) => parseInt(a, 10) - parseInt(b, 10));
    for (const f of files) {
      try {
        const t = JSON.parse(readFileSync(join(turnsDir, f), "utf8")).turn;
        // The file is written when the round ends: its time places the round
        // against the memory samples.
        const endedAt = Math.round(statSync(join(turnsDir, f)).mtimeMs);
        const p = t?.providerState?.providerPayload ?? {};
        rounds.push({ modelMs: t?.modelMs ?? 0, toolMs: t?.toolDispatchMs ?? 0, ttftMs: p.ttftMs ?? null,
          promptTokens: (p.usageInputTokens ?? p.usagePromptTokens ?? 0) + (p.cacheReadTokens ?? 0) + (p.cacheCreateTokens ?? 0),
          outputTokens: p.usageOutputTokens ?? p.usageCompletionTokens ?? 0, model: p.model ?? null, endedAt });
      } catch { /* partial */ }
    }
  }
  return rounds;
}

function countBy(xs) { const m = {}; for (const x of xs) m[x] = (m[x] ?? 0) + 1; return m; }

// Memory beside the timings, every few seconds: free system RAM, what the
// Ollama processes hold resident, and the card's used VRAM. A local model's
// prompt reading ran 6,000+ tokens/s in a probe and 350 in a run; whether the
// slow rounds line up with RAM pressure (a model table read from RAM through
// the file mapping) or a full card needs these next to each round's time.
function memorySampler(everyMs = 5_000) {
  const samples = [];
  const run = (cmd, args) => new Promise((res) => execFile(cmd, args, { timeout: 4_000, windowsHide: true }, (e, out) => res(e ? "" : String(out))));
  const tick = async () => {
    const [ws, gpu] = await Promise.all([
      run("powershell", ["-NoProfile", "-Command", "(Get-Process ollama*,llama* -ErrorAction SilentlyContinue | Measure-Object WorkingSet64 -Sum).Sum"]),
      run("nvidia-smi", ["--query-gpu=memory.used", "--format=csv,noheader,nounits"]),
    ]);
    samples.push({ t: Date.now(), freeRamMB: Math.round(freemem() / 2 ** 20), ollamaResidentMB: Math.round(Number(ws.trim() || 0) / 2 ** 20), gpuUsedMB: Number(gpu.trim()) || null });
  };
  void tick();
  const timer = setInterval(() => { void tick(); }, everyMs);
  return { stop() { clearInterval(timer); return samples; } };
}

async function runOne(targetLabel, taskName, rep, outDir) {
  const target = TARGETS[targetLabel];
  const task = TASKS[taskName];
  const workDir = join(tmpdir(), "lax-cu-bench", `${targetLabel}-${taskName}-${rep}-${Date.now()}`);
  mkdirSync(workDir, { recursive: true });
  const server = await startIsolatedServer({ repoRoot, provider: target.provider, model: target.model, seedWorkspace: null, logLines: 2000, toolPolicyRules: RIG_POLICY_RULES, maxLifetimeMs: TASK_TIMEOUT_MS + 5 * 60_000 });
  let before = new Set();
  const result = { target: targetLabel, provider: target.provider, model: target.model, task: taskName, rep, workDir };
  try {
    before = appPids();
    await server.api("POST", "/api/settings", { enableComputerControl: true });
    // --warm: read a local model's file-resident tables into the OS cache first
    // (warm-lazy-tensors.mjs). The read's time says whether they were cached.
    if (warm && target.provider === "local") {
      result.warm = [];
      for (const blob of await modelBlobs(target.model)) {
        const ranges = lazyTensorRanges(blob);
        if (ranges.length) result.warm.push({ ...warmRanges(blob, ranges), tensors: ranges.map((x) => x.name) });
      }
    }
    const t0 = Date.now();
    const memory = memorySampler();
    const reply = await chatTurn(server, task.prompt(workDir)).finally(() => { result.memory = memory.stop(); });
    result.wallMs = Date.now() - t0;
    result.reply = reply.text.trim().slice(-600);
    result.error = reply.error || null;
    result.approvals = reply.approvals;
    const calls = emittedToolCalls(server.dataDir);
    result.toolCalls = countBy(calls.map((c) => c.name));
    result.computerActions = calls.filter((c) => c.name === "computer").map((c) => { try { return JSON.parse(c.arguments).action; } catch { return "?"; } });
    result.blockedCalls = calls.filter((c) => c.status === "blocked" || c.status === "declined").map((c) => c.name);
    const rounds = roundsOf(server.dataDir);
    result.rounds = rounds.length;
    result.modelMs = rounds.reduce((s, r) => s + r.modelMs, 0);
    result.toolMs = rounds.reduce((s, r) => s + r.toolMs, 0);
    result.maxPromptTokens = Math.max(0, ...rounds.map((r) => r.promptTokens));
    result.models = [...new Set(rounds.map((r) => r.model).filter(Boolean))];
    result.perRound = rounds;
    result.failure = result.error ?? task.check(workDir, reply.text);
    result.pass = result.failure === null;
  } catch (e) {
    result.pass = false; result.failure = `rig: ${e.message}`;
  } finally {
    cleanUp(before, workDir);
    result.serverExited = server.exitedOnItsOwn();
    writeFileSync(join(outDir, `${targetLabel}-${taskName}-${rep}.log`), server.logTail());
    await server.stop();
    server.cleanup();
  }
  return result;
}

function arg(name, fallback) { const i = process.argv.indexOf(`--${name}`); return i >= 0 ? process.argv[i + 1] : fallback; }

const targets = arg("targets", "claude,codex,grok").split(",");
const warm = process.argv.includes("--warm");
// --lock: the isolated server keeps a local model's file-read tables locked in
// RAM while chat holds it (src/local-runtimes/table-lock.ts, off by default).
if (process.argv.includes("--lock")) process.env.LAX_LOCK_MODEL_TABLES = "1";
const taskNames = arg("tasks", "all") === "all" ? Object.keys(TASKS) : arg("tasks").split(",");
const reps = Number(arg("reps", "1"));
const outDir = join(here, "results", new Date().toISOString().replace(/[:.]/g, "-"));
mkdirSync(outDir, { recursive: true });

// A local model stays in GPU memory for Ollama's keep-alive after the run.
// qwen4 holds ~23 GB of a 32 GB card: with it loaded, a restart of the owner's
// desktop app had no video memory left and drew a black window (2026-12-17).
// So the run unloads every local model it used when it ends, and on Ctrl+C.
async function unloadLocalModels() {
  const models = [...new Set(targets.map((t) => TARGETS[t]).filter((x) => x.provider === "local").map((x) => x.model))];
  for (const model of models) {
    try {
      await fetch("http://127.0.0.1:11434/api/generate", { method: "POST", body: JSON.stringify({ model, keep_alive: 0 }) });
      console.log(`unloaded ${model}`);
    } catch (e) { console.log(`could not unload ${model}: ${e.message}`); }
  }
}
for (const sig of ["SIGINT", "SIGTERM"]) process.on(sig, () => { void unloadLocalModels().finally(() => process.exit(130)); });

const all = [];
try {
for (let rep = 1; rep <= reps; rep++) {
  for (const taskName of taskNames) {
    for (const t of targets) {
      const r = await runOne(t, taskName, rep, outDir);
      all.push(r);
      writeFileSync(join(outDir, "results.json"), JSON.stringify(all, null, 2));
      console.log(`${r.pass ? "PASS" : "FAIL"} ${t} ${taskName} #${rep}  ${((r.wallMs ?? 0) / 1000).toFixed(1)}s  rounds=${r.rounds ?? "?"} model=${((r.modelMs ?? 0) / 1000).toFixed(1)}s tools=${((r.toolMs ?? 0) / 1000).toFixed(1)}s actions=${r.computerActions?.length ?? 0}${r.failure ? `  (${r.failure})` : ""}`);
    }
  }
}
console.log(`results: ${join(outDir, "results.json")}`);
} finally {
  await unloadLocalModels();
}
// The isolated-server helpers leave handles open (the parent-death watchdog
// pipe); without this the run printed its results and never exited.
process.exit(0);
