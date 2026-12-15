#!/usr/bin/env -S npx tsx
// One build of the same project, held-out scenarios and plan, per model
// configuration: the boss (judgments) and the workers (code) in the cloud, a
// cloud boss with workers on this machine (hybrid), or both on this machine.
// Each runs on its own isolated server (eval/op-outcomes/isolated.mjs), never
// the user's: a fresh data dir and workspace, the user's ~/.lax read only for
// the one provider credential the chat needs.
//
//   npx tsx eval/hybrid-build/run.mjs --config hybrid [--fixture tip-split] [--judge claude]
//
// The fixture (a project folder holding spec/spec.md and spec/plan.md, and a
// scenarios/ folder) is read from the private eval folder, never the repo:
// the repo is public, and a suite anyone can read is one a build can be
// tuned to. ~/.lax-eval-private/hybrid-build/fixtures/<name>/, or
// LAX_EVAL_PRIVATE_DIR in place of ~/.lax-eval-private.
//
// What it measures, per run: held-out scenarios passed (scored after the build
// by one fixed judge for every configuration, never the build's own boss),
// wall time, and model tokens by provider. Results go to the private eval
// folder's results/ (~/.lax-eval-private, or LAX_EVAL_PRIVATE_DIR).
//
// A run spends real model time: hours of GPU for a local worker and cloud
// tokens for a cloud boss or worker. Run it when asked.
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { execFileSync } from "node:child_process";
import { homedir, tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { resolveRigTarget } from "../op-outcomes/isolated.mjs";
import { scoreApp } from "./judge.mjs";

const here = dirname(fileURLToPath(import.meta.url));
const repoRoot = join(here, "..", "..");
const arg = (name, fallback) => {
  const i = process.argv.indexOf(`--${name}`);
  return i >= 0 ? process.argv[i + 1] : fallback;
};

const configs = JSON.parse(readFileSync(join(here, "configs.json"), "utf8")).configs;
const config = configs.find((c) => c.id === arg("config", ""));
if (!config) {
  console.error(`--config is one of: ${configs.map((c) => c.id).join(", ")}`);
  process.exit(2);
}
const privateDir = process.env.LAX_EVAL_PRIVATE_DIR ?? join(homedir(), ".lax-eval-private");
const fixtureName = arg("fixture", "tip-split");
const fixture = join(privateDir, "hybrid-build", "fixtures", fixtureName);
if (!existsSync(join(fixture, "project", "spec", "plan.md"))) {
  console.error(`no fixture at ${fixture} (it needs project/spec/plan.md and scenarios/)`);
  process.exit(2);
}
const judgeLabel = arg("judge", "claude");
const providers = JSON.parse(readFileSync(join(repoRoot, "eval", "op-outcomes", "providers.json"), "utf8")).providers;
const judge = providers.find((p) => p.label === judgeLabel);
if (!judge) { console.error(`--judge is a label in eval/op-outcomes/providers.json`); process.exit(2); }
const BUILD_LIMIT_MS = Number(arg("limit-min", "300")) * 60_000;

/** Answer an approval card over the chat socket, as the owner's click would. */
async function answerApproval(server, approvalId, approved) {
  const { WebSocket } = await import("ws");
  const token = String(server.headers.Authorization ?? "").replace(/^Bearer\s+/i, "");
  const url = `${server.baseUrl.replace(/^http/, "ws")}/ws/chat?token=${encodeURIComponent(token)}`;
  await new Promise((resolve) => {
    const ws = new WebSocket(url);
    const done = () => { try { ws.close(); } catch { /* already closed */ } resolve(); };
    ws.on("open", () => { ws.send(JSON.stringify({ type: "approval_response", approvalId, approved })); setTimeout(done, 250); });
    ws.on("error", done);
    setTimeout(done, 5_000);
  });
}

/** One chat turn over SSE: the tools it called and its last error. The one
 *  card the owner would approve here is the build's start; any other is
 *  declined and recorded, since the kickoff asked for nothing else. */
async function chatTurn(server, sessionId, message, timeoutMs) {
  const out = { tools: [], error: "", text: "", declined: [] };
  const ac = new AbortController();
  const timer = setTimeout(() => ac.abort(), timeoutMs);
  try {
    const res = await fetch(`${server.baseUrl}/api/chat`, {
      method: "POST", headers: server.headers, body: JSON.stringify({ message, sessionId }), signal: ac.signal,
    });
    if (!res.ok) { out.error = `HTTP ${res.status}`; return out; }
    let buf = "";
    for await (const chunk of res.body) {
      buf += Buffer.from(chunk).toString("utf8");
      let idx;
      while ((idx = buf.indexOf("\n")) >= 0) {
        const line = buf.slice(0, idx); buf = buf.slice(idx + 1);
        if (!line.startsWith("data:")) continue;
        let ev; try { ev = JSON.parse(line.slice(5).trim()); } catch { continue; }
        if (ev.type === "approval_requested" && ev.approvalId) {
          const approved = ev.toolName === "run_build_plan";
          if (!approved) out.declined.push(ev.toolName);
          await answerApproval(server, ev.approvalId, approved);
        } else if (ev.type === "tool_start" && ev.toolName) out.tools.push(ev.toolName);
        else if (ev.type === "stream" && typeof ev.delta === "string") out.text += ev.delta;
        else if (ev.type === "error" && ev.message) out.error = ev.message;
      }
    }
  } catch (e) {
    out.error = e.name === "AbortError" ? `turn timeout ${timeoutMs} ms` : e.message;
  } finally {
    clearTimeout(timer);
  }
  return out;
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const readJson = (p) => { try { return JSON.parse(readFileSync(p, "utf8")); } catch { return null; } };

/** The build's own record until it ends: halted, paused or abandoned, or
 *  complete. A clean finish deletes the record (orchestrator/state.ts clear),
 *  so a record that was there and is gone is a build that completed. */
async function waitForBuild(server, projectDir, startedAt) {
  const file = join(projectDir, ".lax-build-run.json");
  let last = null;
  for (;;) {
    const state = readJson(file);
    if (state && ["complete", "halted", "paused", "abandoned"].includes(state.phase)) return state;
    // The chat may lead the build from its kickoff turn, which then ends
    // with the build: the record can be gone before this first looks. The
    // engine's history, written as a build runs, says one ran here.
    if (!state && (last || existsSync(join(projectDir, ".lax-build-history.json")))) return { ...(last ?? {}), phase: "complete" };
    if (state) last = state;
    if (server.exitedOnItsOwn?.()) return { phase: "server-exited", haltReason: server.logTail().slice(-2000) };
    if (Date.now() - startedAt > BUILD_LIMIT_MS) return { ...(state ?? {}), phase: "eval-time-limit" };
    await sleep(15_000);
  }
}

/** Model tokens the build's turns spent, by provider (usage-log.json). One-shot
 *  judgments are not in it: their count is the build's, from its record. */
function tokensByProvider(dataDir) {
  const records = readJson(join(dataDir, "usage-log.json")) ?? [];
  const by = {};
  for (const r of records) {
    const k = `${r.provider}/${r.model}`;
    by[k] ??= { input: 0, output: 0, calls: 0 };
    by[k].input += r.inputTokens ?? 0;
    by[k].output += r.outputTokens ?? 0;
    by[k].calls += 1;
  }
  return by;
}

const project = "tip-split";
mkdirSync(join(privateDir, "hybrid-build", "results"), { recursive: true });
const seed = mkdtempSync(join(tmpdir(), "lax-hybrid-seed-"));
mkdirSync(join(seed, "apps"), { recursive: true });
cpSync(join(fixture, "project"), join(seed, "apps", project), { recursive: true });

console.error(`[hybrid-build] ${config.id}: chat ${config.chat}, boss ${config.boss}, worker ${config.worker}`);
const server = await resolveRigTarget({ repoRoot, argv: ["--provider", config.chat], seedWorkspace: seed, maxLifetimeMs: BUILD_LIMIT_MS + 30 * 60_000 });
const projectDir = join(server.workspace, "apps", project);
const result = { config, fixture: fixtureName, judge: judgeLabel, startedAt: new Date().toISOString() };
try {
  const git = (...a) => execFileSync("git", a, { cwd: projectDir, stdio: "ignore" });
  git("init", "-q");
  git("-c", "user.email=eval@lax.local", "-c", "user.name=eval", "add", "-A");
  git("-c", "user.email=eval@lax.local", "-c", "user.name=eval", "commit", "-q", "-m", "spec and plan");
  // The suite is sealed where the build's own finish gates look for it, as
  // the /greenfield flow leaves it; the building agents never read it.
  cpSync(join(fixture, "scenarios"), join(server.dataDir, "holdout", project), { recursive: true });

  const started = Date.now();
  // The chat that starts a build may lead it from the same turn (build_next),
  // so the turn can last as long as the build: its stream is held open for
  // the whole of it, since only an open stream answers an approval card.
  const kick = await chatTurn(server, `eval-${config.id}`,
    `Run the build plan for the project apps/${project} with run_build_plan, boss_model "${config.boss}" and worker_model "${config.worker}". ` +
    "Run it as it is: do not change the spec or the plan.", BUILD_LIMIT_MS);
  result.kickoff = { tools: kick.tools, error: kick.error, declined: kick.declined };
  if (!kick.tools.includes("run_build_plan")) {
    result.outcome = { phase: "not-started", reason: kick.error || kick.text.slice(0, 500) };
  } else {
    const end = await waitForBuild(server, projectDir, started);
    result.outcome = { phase: end.phase, haltReason: end.haltReason ?? "", landedChunks: end.landedChunks ?? [], currentChunk: end.currentChunk ?? null };
    result.wallMinutes = Math.round((Date.now() - started) / 60_000);
    // The engine's own count of the time the build ran, from its history.
    const buildMs = readJson(join(projectDir, ".lax-build-history.json"))?.buildMs;
    if (typeof buildMs === "number") result.buildMinutes = Math.round(buildMs / 60_000);
    result.tokens = tokensByProvider(server.dataDir);
  }
} finally {
  await server.stop();
}
result.score = result.outcome?.phase === "not-started" ? null : await scoreApp({ repoRoot, judge, projectDir, scenariosDir: join(fixture, "scenarios") });
// The built app is kept with the result, so it can be scored again (a judge
// or driver fix) without building it again. node_modules is left behind.
const stamp = new Date().toISOString().replace(/[:.]/g, "-");
const keptApp = join(privateDir, "hybrid-build", "results", `${stamp}-${config.id}-app`);
cpSync(projectDir, keptApp, { recursive: true, filter: (src) => !/[\\/]node_modules([\\/]|$)/.test(src) });
result.app = keptApp;
server.cleanup?.();
rmSync(seed, { recursive: true, force: true });

const resultsDir = join(privateDir, "hybrid-build", "results");
const file = join(resultsDir, `${stamp}-${config.id}.json`);
writeFileSync(file, JSON.stringify(result, null, 2));
console.log(JSON.stringify({ config: config.id, outcome: result.outcome, wallMinutes: result.wallMinutes, buildMinutes: result.buildMinutes, passed: result.score?.passed, of: result.score?.of, file }, null, 2));
process.exit(0);
