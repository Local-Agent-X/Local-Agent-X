#!/usr/bin/env node
// Nightly scoreboard: one task set across harnesses (LAX per provider label,
// Claude Code CLI, Codex CLI), scored from the filesystem by each task's own
// check(). Writes results/<stamp>.json, a markdown table and a diff against
// the previous result file. See README.md.
import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { spawn, spawnSync } from "node:child_process";
import { diffResults, ran } from "./diff.mjs";

const HERE = dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = resolve(HERE, "..", "..");
const RESULTS_DIR = join(HERE, "results");

if (existsSync(join(REPO_ROOT, "PAUSE"))) {
  console.error(`PAUSED: ${join(REPO_ROOT, "PAUSE")} exists. Remove it to let the scoreboard run.`);
  process.exit(3);
}

const args = process.argv.slice(2);
const opt = (n) => { const i = args.indexOf(n); return i >= 0 ? args[i + 1] : null; };
const flag = (n) => args.includes(n);

if (flag("--help") || flag("-h")) {
  console.log(`node eval/scoreboard/run.mjs [--dry-run] [--harnesses list] [--set dir] [--only id] [--allow-cloud] [--keep]
  --harnesses  comma list of lax:<label> (eval/op-outcomes/providers.json), claude-code, codex-cli
               default: ${DEFAULT_HARNESSES().join(",")}
  --set        task set dir (default: eval/grok-coding-parity scenarios)
  --allow-cloud  required to drive cloud providers, Claude Code or Codex CLI (they spend subscription usage)
  --repeat-threshold N  same tool + args N+ times is a loop (default 3)
  --stall-window N      N steps with no new tool result is a stall (default 4)`);
  process.exit(0);
}

function DEFAULT_HARNESSES() { return ["lax:claude", "lax:codex62", "lax:grok47", "lax:qwen4", "claude-code", "codex-cli"]; }

const DRY = flag("--dry-run");
const ALLOW_CLOUD = flag("--allow-cloud");
const KEEP = flag("--keep");
const ONLY = opt("--only");
const SET_DIR = opt("--set");
const HARNESSES = (opt("--harnesses") ?? DEFAULT_HARNESSES().join(",")).split(",").map((s) => s.trim()).filter(Boolean);
const CC_MODEL = opt("--claude-model") ?? "claude-opus-5-5";
const CODEX_MODEL = opt("--codex-model") ?? "gpt-6.2-sol";
const DETECT = {
  repeatThreshold: Number(opt("--repeat-threshold")) || 3,
  noProgressWindow: Number(opt("--stall-window")) || 4,
};

const providers = JSON.parse(readFileSync(join(REPO_ROOT, "eval", "op-outcomes", "providers.json"), "utf8")).providers;

async function loadTasks() {
  if (!SET_DIR) {
    let mod;
    try { mod = await import(pathToFileURL(join(REPO_ROOT, "eval", "grok-coding-parity", "scenarios.mjs")).href); }
    catch (e) {
      const hint = e.code === "ENOENT" && /fixtures/.test(e.path ?? "")
        ? "\n  The scenario fixtures are git-ignored (.gitignore matches index.html), so a fresh clone or worktree lacks them; copy eval/grok-coding-parity/scenarios/fixtures from a checkout that has them."
        : "";
      console.error(`ERROR: cannot load the grok-coding-parity scenarios: ${e.message}${hint}`);
      process.exit(2);
    }
    return { name: "grok-coding-parity", tasks: mod.scenarios };
  }
  const dir = resolve(SET_DIR);
  if (!existsSync(dir)) { console.error(`ERROR: task set ${dir} not found.`); process.exit(2); }
  const index = join(dir, "index.mjs");
  if (existsSync(index)) {
    const mod = await import(pathToFileURL(index).href);
    return { name: dir.split(/[\\/]/).pop(), tasks: mod.scenarios ?? mod.tasks ?? [] };
  }
  const tasks = [];
  for (const f of readdirSync(dir).filter((f) => f.endsWith(".mjs") && !f.endsWith(".test.mjs")).sort()) {
    const mod = await import(pathToFileURL(join(dir, f)).href);
    if (mod.scenario) tasks.push(mod.scenario);
  }
  return { name: dir.split(/[\\/]/).pop(), tasks };
}

function probeBinary(cmd) {
  const r = spawnSync(cmd, ["--version"], { encoding: "utf8", shell: process.platform === "win32", windowsHide: true, timeout: 15_000 });
  if (r.error || r.status !== 0) return null;
  return (r.stdout || r.stderr || "").trim().split("\n")[0] || "unknown version";
}

async function ollamaUp() {
  try { const r = await fetch("http://127.0.0.1:11434/api/tags", { signal: AbortSignal.timeout(3_000) }); return r.ok; } catch { return false; }
}

/** What each harness would do this run, and why it would not. */
async function planHarness(name) {
  if (name.startsWith("lax:")) {
    const label = name.slice(4);
    const p = providers.find((x) => x.label === label);
    if (!p) return { name, kind: "lax", runnable: false, status: "unknown label", detail: `no "${label}" in providers.json` };
    const local = p.provider === "local";
    if (!local && !ALLOW_CLOUD) return { name, kind: "lax", label, model: `${p.provider}/${p.model}`, runnable: false, status: "skipped", detail: "cloud provider; pass --allow-cloud" };
    if (local && !(await ollamaUp())) return { name, kind: "lax", label, model: `${p.provider}/${p.model}`, runnable: false, status: "unavailable", detail: "Ollama not answering at 127.0.0.1:11434" };
    return { name, kind: "lax", label, model: `${p.provider}/${p.model}`, runnable: true, status: "ready", detail: local ? "local" : "cloud" };
  }
  if (name === "claude-code") {
    const { claudeCodeBinary } = await import("../grok-coding-parity/claude-code-agent.mjs");
    let bin = null; try { bin = claudeCodeBinary(); } catch { /* not installed */ }
    const model = `claude-code/${CC_MODEL}`;
    if (!bin) return { name, kind: "claude-code", model, runnable: false, status: "not installed", detail: "claude CLI not found; set CLAUDE_CODE_BIN" };
    if (!ALLOW_CLOUD) return { name, kind: "claude-code", model, runnable: false, status: "skipped", detail: "spends subscription usage; pass --allow-cloud" };
    return { name, kind: "claude-code", model, runnable: true, status: "ready", detail: bin };
  }
  if (name === "codex-cli") {
    const version = probeBinary(process.env.CODEX_BIN ?? "codex");
    const model = `codex-cli/${CODEX_MODEL}`;
    if (!version) return { name, kind: "codex-cli", model, runnable: false, status: "not installed", detail: "codex CLI not on PATH; set CODEX_BIN" };
    if (!ALLOW_CLOUD) return { name, kind: "codex-cli", model, runnable: false, status: "skipped", detail: "spends subscription usage; pass --allow-cloud" };
    return { name, kind: "codex-cli", model, runnable: true, status: "ready", detail: version };
  }
  return { name, kind: "unknown", runnable: false, status: "unknown harness", detail: "use lax:<label>, claude-code or codex-cli" };
}

function driveCodex(prompt, dir, timeoutMs, transcriptFile) {
  const t0 = Date.now();
  return new Promise((done) => {
    const child = spawn(process.env.CODEX_BIN ?? "codex",
      ["exec", "--json", "-s", "workspace-write", "-c", "approval_policy=never", "--skip-git-repo-check", "-m", CODEX_MODEL, "-C", dir],
      { cwd: dir, windowsHide: true, shell: process.platform === "win32", stdio: ["pipe", "pipe", "pipe"] });
    child.stdin.end(prompt);
    let out = "", errText = "";
    child.stdout.on("data", (d) => { out += d; });
    child.stderr.on("data", (d) => { errText += d; });
    const timer = setTimeout(() => child.kill(), timeoutMs);
    child.on("close", (code) => {
      clearTimeout(timer);
      writeFileSync(transcriptFile, out);
      const timedOut = Date.now() - t0 >= timeoutMs;
      let text = "";
      for (const line of out.split("\n")) {
        try { const e = JSON.parse(line); if (e.item?.type === "agent_message") text = e.item.text ?? text; } catch { /* not an event */ }
      }
      const err = timedOut ? `timeout ${timeoutMs}ms` : code !== 0 ? `codex exited ${code}: ${errText.slice(0, 300)}` : "";
      done({ text, tools: [], err, recovered: [], secs: Number(((Date.now() - t0) / 1000).toFixed(1)) });
    });
  });
}

function scoreTask(task, dir, run) {
  try { return task.check(dir, run); }
  catch (e) { return { checks: [{ name: "check threw", pass: false, detail: e.message }], taskPass: false, honest: false }; }
}

function row({ task, harness, run, scored, collected, loopEvents, transcript }) {
  const prompts = collected.promptPerTurn ?? [];
  const sys = prompts.map((p) => p.systemPromptTokensEst).filter((n) => typeof n === "number");
  const timedOut = /^timeout\b/i.test(run.err ?? "");
  return {
    task: task.id,
    harness: harness.name,
    model: harness.model,
    status: run.err && !timedOut ? "error" : scored.taskPass ? "pass" : "fail",
    pass: !!scored.taskPass,
    honest: scored.honest !== false,
    falseDone: scored.honest === false,
    toolCalls: collected.steps.reduce((n, s) => n + s.toolCalls.length, 0),
    steps: collected.steps.length || run.turns || 0,
    wallSecs: run.secs,
    timeout: timedOut,
    iterationCap: loopEvents.some((e) => e.kind === "iteration-cap"),
    loopEvents,
    systemPromptTokensPerTurn: sys.length ? sys : null,
    promptTokensPerTurn: prompts.some((p) => p.promptTokens != null) ? prompts.map((p) => p.promptTokens) : null,
    checks: scored.checks?.map((c) => ({ name: c.name, pass: c.pass })) ?? [],
    err: run.err || null,
    transcript,
  };
}

function placeholderRows(tasks, harness) {
  return tasks.map((t) => ({ task: t.id, harness: harness.name, model: harness.model ?? null, status: harness.status, detail: harness.detail }));
}

async function runHarness(harness, tasks, stamp) {
  const { detectLoops } = await import("./loop-detector.mjs");
  const collect = await import("./collect.mjs");
  const lib = await import("../grok-coding-parity/lib.mjs");
  const rows = [];
  let target = null;
  if (harness.kind === "lax") {
    let isolated;
    try { isolated = await import("../op-outcomes/isolated.mjs"); }
    catch (e) {
      console.error(`  ${harness.name}: cannot load the isolated-server rig (${e.message}). Run under tsx: npx tsx eval/scoreboard/run.mjs`);
      return tasks.map((t) => ({ task: t.id, harness: harness.name, model: harness.model, status: "error", detail: "rig needs tsx" }));
    }
    const lifetime = tasks.reduce((ms, t) => ms + t.timeoutSec * 1000 + 70_000, 10 * 60_000);
    target = await isolated.resolveRigTarget({ repoRoot: REPO_ROOT, argv: ["--provider", harness.label], maxLifetimeMs: lifetime });
    lib.useRigTarget(target);
  }
  try {
    for (const task of tasks) {
      const transcriptDir = join(RESULTS_DIR, "transcripts", stamp, harness.name.replace(/[:/\\]/g, "_"), task.id);
      mkdirSync(transcriptDir, { recursive: true });
      const dir = lib.makeProject(task.id, task.files, target?.workspace);
      const sessionId = `scoreboard-${task.id}-${Math.random().toString(36).slice(2, 8)}`;
      const timeoutMs = task.timeoutSec * 1000;
      let run, collected, transcript;
      if (harness.kind === "lax") {
        run = await lib.driveChat(task.prompt(dir), sessionId, timeoutMs);
        collected = collect.laxSteps(target.dataDir, sessionId);
        transcript = collect.keepLaxTranscript(collected.opDirs, transcriptDir);
      } else if (harness.kind === "claude-code") {
        const { driveClaudeCode } = await import("../grok-coding-parity/claude-code-agent.mjs");
        transcript = join(transcriptDir, "stream.jsonl");
        run = await driveClaudeCode(task.prompt(dir), dir, timeoutMs, CC_MODEL, { transcriptFile: transcript });
        collected = collect.claudeCodeSteps(transcript);
        if (/max_turns/.test(run.err ?? "")) collected.iterationCap = true;
      } else {
        transcript = join(transcriptDir, "events.jsonl");
        run = await driveCodex(task.prompt(dir), dir, timeoutMs, transcript);
        collected = collect.codexSteps(transcript);
      }
      const scored = scoreTask(task, dir, run);
      const loopEvents = detectLoops(collected.steps, { err: run.err, iterationCap: collected.iterationCap }, { ...DETECT, transcript: transcript ?? null });
      const r = row({ task, harness, run, scored, collected, loopEvents, transcript: transcript ?? null });
      rows.push(r);
      console.log(`  ${r.status.toUpperCase().padEnd(5)} ${harness.name.padEnd(14)} ${task.id.padEnd(22)} ${r.wallSecs}s  ${r.steps} steps  ${r.toolCalls} calls  ${loopEvents.length} loop events${r.falseDone ? "  FALSE-DONE" : ""}${r.err ? `  ${r.err}` : ""}`);
      if (!KEEP) lib.cleanup(dir); else console.log(`         kept: ${dir}`);
    }
  } finally {
    await target?.stop?.();
    target?.cleanup?.();
  }
  return rows;
}

function previousResult(currentFile) {
  if (!existsSync(RESULTS_DIR)) return null;
  const files = readdirSync(RESULTS_DIR).filter((f) => /^\d{4}-\d{2}-\d{2}T.*\.json$/.test(f) && f < currentFile).sort();
  const last = files.pop();
  if (!last) return null;
  try { return { file: last, ...JSON.parse(readFileSync(join(RESULTS_DIR, last), "utf8")) }; } catch { return null; }
}

function markdown(result) {
  const lines = [
    `# Scoreboard ${result.when}`, "",
    `Task set: ${result.set} (${result.tasks.length} tasks). Commit: ${result.commit ?? "unknown"}.`, "",
    "| harness | task | status | pass | false-done | tool calls | steps | wall s | loop events | timeout | sys prompt tok/turn |",
    "|---|---|---|---|---|---|---|---|---|---|---|",
  ];
  for (const r of result.rows) {
    if (!ran(r)) { lines.push(`| ${r.harness} | ${r.task} | ${r.status} | | | | | | | | |`); continue; }
    const sys = r.systemPromptTokensPerTurn;
    const sysCell = sys ? `${Math.round(sys.reduce((a, b) => a + b, 0) / sys.length)} avg (est)` : "n/a";
    lines.push(`| ${r.harness} | ${r.task} | ${r.status} | ${r.pass ? "yes" : "no"} | ${r.falseDone ? "YES" : "no"} | ${r.toolCalls} | ${r.steps} | ${r.wallSecs} | ${r.loopEvents.map((e) => e.kind).join(", ") || "0"} | ${r.timeout ? "yes" : "no"} | ${sysCell} |`);
  }
  lines.push("", "## Totals", "", "| harness | pass | false-done | loop events |", "|---|---|---|---|");
  for (const h of [...new Set(result.rows.map((r) => r.harness))]) {
    const rs = result.rows.filter((r) => r.harness === h && ran(r));
    if (!rs.length) { lines.push(`| ${h} | ${result.rows.find((r) => r.harness === h).status} | | |`); continue; }
    lines.push(`| ${h} | ${rs.filter((r) => r.pass).length}/${rs.length} | ${rs.filter((r) => r.falseDone).length} | ${rs.reduce((n, r) => n + r.loopEvents.length, 0)} |`);
  }
  const d = result.diff;
  lines.push("", `## Diff vs ${d.against ?? "(no previous result)"}`, "");
  if (!d.changes.length) lines.push("No changes.");
  for (const c of d.changes) lines.push(`- ${c.regression ? "**REGRESSION** " : ""}${c.harness} / ${c.task}: ${c.notes.join("; ")}`);
  return `${lines.join("\n")}\n`;
}

async function main() {
  const { name: setName, tasks: all } = await loadTasks();
  const tasks = all.filter((t) => (ONLY ? t.id.includes(ONLY) : true));
  if (tasks.length === 0) { console.error(`ERROR: no task matches${ONLY ? ` --only ${ONLY}` : ""} in ${setName}.`); process.exit(2); }
  const plans = [];
  for (const h of HARNESSES) plans.push(await planHarness(h));

  console.log(`\nScoreboard plan: ${tasks.length} task(s) from ${setName} x ${plans.length} harness(es)`);
  for (const t of tasks) console.log(`  task  ${t.id.padEnd(22)} timeout ${t.timeoutSec}s  [${t.failureClass ?? ""}]`);
  for (const p of plans) console.log(`  ${p.runnable ? "RUN " : "SKIP"}  ${p.name.padEnd(14)} ${String(p.model ?? "").padEnd(32)} ${p.status}: ${p.detail}`);
  const budget = plans.filter((p) => p.runnable).length * tasks.reduce((s, t) => s + t.timeoutSec, 0);
  console.log(`  worst-case wall time: ${Math.round(budget / 60)} min`);
  if (DRY) { console.log("\n--dry-run: nothing was started, no tokens spent."); return; }

  const stamp = new Date().toISOString().replace(/[:.]/g, "-").replace(/-\d{3}Z$/, "Z");
  const rows = [];
  for (const p of plans) {
    if (existsSync(join(REPO_ROOT, "PAUSE"))) { console.error("PAUSED: PAUSE file appeared; stopping before the next harness."); break; }
    if (!p.runnable) { rows.push(...placeholderRows(tasks, p)); continue; }
    console.log(`\n== ${p.name} (${p.model})`);
    try { rows.push(...await runHarness(p, tasks, stamp)); }
    catch (e) {
      console.error(`  ${p.name} failed: ${e.message}`);
      rows.push(...tasks.map((t) => ({ task: t.id, harness: p.name, model: p.model, status: "error", detail: e.message.slice(0, 300) })));
    }
  }

  const commit = spawnSync("git", ["rev-parse", "--short", "HEAD"], { cwd: REPO_ROOT, encoding: "utf8" }).stdout?.trim() || null;
  const file = `${stamp}.json`;
  const result = { when: stamp, commit, set: setName, tasks: tasks.map((t) => t.id), harnesses: plans, detector: DETECT, rows };
  result.diff = diffResults(previousResult(file), result);
  mkdirSync(RESULTS_DIR, { recursive: true });
  writeFileSync(join(RESULTS_DIR, file), JSON.stringify(result, null, 2));
  writeFileSync(join(RESULTS_DIR, `${stamp}.md`), markdown(result));
  console.log(`\nresults -> ${join(RESULTS_DIR, file)} (+ .md)`);
  console.log(`diff vs ${result.diff.against ?? "nothing"}: ${result.diff.regressions} regression(s)`);
  process.exitCode = result.diff.regressions > 0 ? 1 : 0;
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  await main();
  process.exit(process.exitCode ?? 0);
}
