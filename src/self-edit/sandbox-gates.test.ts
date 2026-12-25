/**
 * The build gate used to exist twice: an async spawn form for registered
 * worktrees (gateBuild) and a synchronous execSync twin for candidate trees
 * (gateBuildAt), free to drift apart on env, output handling and verdict text.
 *
 * These pin the unification — the same tree yields the same verdict whether it
 * is addressed by worktree name or by path — and the reason for it: the async
 * form leaves the event loop free while npm runs. The deps gate's `npm ci` is
 * pinned to the same credential-scrubbed env as the build.
 *
 * The smoke gate runs for real too, against a loopback server standing in for
 * the booted probe: only the assistant's own words from the chat route, then
 * healthy endpoints, pass.
 */
import { execFileSync, type ChildProcess } from "node:child_process";
import { EventEmitter } from "node:events";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer, type IncomingHttpHeaders, type Server, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { openEventStream, sseWrite } from "../server-utils.js";
import type { ServerEvent } from "../types.js";
import { activeWorktrees } from "../agency/worktree-core.js";
import { BUILD_TIMEOUT_MS, gateBuild, gateBuildAtAsync, gateDeps, gateFailureDetail, gateSmoke, killProbe, PROBE_EXIT_WAIT_MS, SMOKE_TIMEOUT_MS } from "./sandbox-gates.js";
import { gateDetailTail } from "./gate-detail-tail.js";

// ── Fixtures ────────────────────────────────────────────────────────────────
const dirs: string[] = [];
const names: string[] = [];

/** A throwaway tree with the given `build` script, registered as a worktree so
 *  it can be addressed BOTH ways. */
function registerTree(buildScript: string, otherScripts: Record<string, string> = {}): { name: string; dir: string } {
  const dir = mkdtempSync(join(tmpdir(), "lax-gate-"));
  const name = `gate-${process.pid}-${names.length}`;
  dirs.push(dir);
  names.push(name);
  writeFileSync(
    join(dir, "package.json"),
    JSON.stringify({ name: "gate-fixture", version: "0.0.0", private: true, scripts: { build: buildScript, ...otherScripts } }),
  );
  activeWorktrees.set(name, {
    path: dir,
    branch: `agent/${name}`,
    baseBranch: "main",
    repoRoot: dir,
    mergedSuccessfully: false,
  });
  return { name, dir };
}

afterEach(() => {
  for (const n of names.splice(0)) activeWorktrees.delete(n);
  for (const d of dirs.splice(0)) {
    try { rmSync(d, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }); } catch { /* %TEMP% reclaims it */ }
  }
});

// ── One build gate, two addressing modes ─────────────────────────────────────
describe("build gate unification", () => {
  it("fails the same way by name and by path, carrying the build's own output", async () => {
    const { name, dir } = registerTree(`node -e "console.error('gate build blew up'); process.exit(1)"`);

    const byName = await gateBuild(name);
    const byPath = await gateBuildAtAsync(dir);

    expect(byName.ok).toBe(false);
    expect(byPath.ok).toBe(byName.ok);
    expect(byPath.skipped).toBe(byName.skipped);
    expect(byName.detail).toContain("gate build blew up");
    expect(byPath.detail).toContain("gate build blew up");
  }, 120_000);

  it("passes the same way by name and by path", async () => {
    const { name, dir } = registerTree(`node -e "console.log('gate built')"`);

    const byName = await gateBuild(name);
    const byPath = await gateBuildAtAsync(dir);

    expect(byName).toMatchObject({ ok: true, skipped: false, detail: "build passed" });
    expect(byPath).toMatchObject({ ok: true, skipped: false, detail: "build passed" });
  }, 120_000);

  // An update runs the compile only; a self_edit keeps the full build with its
  // static checks (2026-11-15: the checks were half of every update's wait).
  it("runs the script it is given: build by default, build:runtime for an update", async () => {
    const { name, dir } = registerTree(`node -e "process.exit(1)"`, { "build:runtime": `node -e "console.log(1)"` });
    expect((await gateBuild(name)).ok).toBe(false);
    expect((await gateBuild(name, undefined, "build:runtime")).ok).toBe(true);
    expect((await gateBuildAtAsync(dir, undefined, "build:runtime")).ok).toBe(true);
  }, 120_000);

  it("reports a missing worktree instead of running anything", async () => {
    const r = await gateBuild("no-such-worktree");
    expect(r).toMatchObject({ ok: false, skipped: false, durationMs: 0, detail: "worktree path not found" });
  });
});

// ── The deps gate installs without the server's credentials ─────────────────
const PROBE_SECRET_KEY = "LAX_SCRUB_PROBE_API_KEY";
const PROBE_SECRET_VALUE = "sk-scrub-probe-6f1d0c2a9b8e7d3c";

/** A git repo whose uncommitted manifest change puts it in the deps gate's
 *  merge delta, with a postinstall that records the env npm ci handed it. */
function registerDepsTree(): { name: string; dir: string } {
  const dir = mkdtempSync(join(tmpdir(), "lax-gate-deps-"));
  const name = `gate-${process.pid}-${names.length}`;
  dirs.push(dir);
  names.push(name);
  const g = (...args: string[]) => execFileSync("git", args, {
    cwd: dir, stdio: "pipe", windowsHide: true,
    env: { ...process.env, GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_SYSTEM: "/dev/null" },
  });
  g("init", "-q", "-b", "main");
  g("-c", "user.name=t", "-c", "user.email=t@t", "commit", "-q", "--allow-empty", "-m", "base");
  writeFileSync(join(dir, "dump-env.cjs"), `require("node:fs").writeFileSync("env.json", JSON.stringify(process.env));\n`);
  const manifest = { name: "deps-fixture", version: "0.0.0", private: true, scripts: { postinstall: "node dump-env.cjs" } };
  writeFileSync(join(dir, "package.json"), JSON.stringify(manifest));
  writeFileSync(join(dir, "package-lock.json"), JSON.stringify({
    name: "deps-fixture", version: "0.0.0", lockfileVersion: 3, requires: true,
    packages: { "": { name: "deps-fixture", version: "0.0.0" } },
  }));
  activeWorktrees.set(name, { path: dir, branch: "main", baseBranch: "main", repoRoot: dir, mergedSuccessfully: false });
  return { name, dir };
}

describe("gateDeps env", () => {
  it("runs npm ci lifecycle scripts without a credential from the server env", async () => {
    const { name, dir } = registerDepsTree();
    process.env[PROBE_SECRET_KEY] = PROBE_SECRET_VALUE;
    let r: Awaited<ReturnType<typeof gateDeps>>;
    try { r = await gateDeps(name); } finally { delete process.env[PROBE_SECRET_KEY]; }

    expect(r).toMatchObject({ ok: true, skipped: false, detail: "isolated npm ci passed" });
    const childEnv = JSON.parse(readFileSync(join(dir, "env.json"), "utf-8")) as Record<string, string>;
    expect(childEnv).not.toHaveProperty(PROBE_SECRET_KEY);
    expect(JSON.stringify(childEnv)).not.toContain(PROBE_SECRET_VALUE);
  }, 120_000);
});

describe("gateDeps on what the edit changed", () => {
  const commitAll = (dir: string): void => {
    for (const args of [["add", "-A"], ["-c", "user.name=t", "-c", "user.email=t@t", "commit", "-q", "-m", "manifest"]]) {
      execFileSync("git", args, { cwd: dir, stdio: "pipe", windowsHide: true, env: { ...process.env, GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_SYSTEM: "/dev/null" } });
    }
  };

  it("installs when a lone uncommitted package.json edit is the whole change", async () => {
    const { name, dir } = registerDepsTree();
    commitAll(dir);
    const manifest = JSON.parse(readFileSync(join(dir, "package.json"), "utf-8")) as object;
    writeFileSync(join(dir, "package.json"), JSON.stringify({ ...manifest, description: "changed" }));

    expect(await gateDeps(name)).toMatchObject({ ok: true, skipped: false, detail: "isolated npm ci passed" });
  }, 120_000);

  it("installs nothing when no manifest changed", async () => {
    const { name, dir } = registerDepsTree();
    commitAll(dir);
    writeFileSync(join(dir, "dump-env.cjs"), "// changed\n");

    expect(await gateDeps(name)).toMatchObject({ ok: true, skipped: true });
  });
});

// ── The blocking twin must be gone, not merely unused ───────────────────────
describe("gateBuildAt retirement", () => {
  it("the execSync twin is no longer exported", async () => {
    const mod = await import("./sandbox-gates.js");
    expect("gateBuildAt" in mod).toBe(false);
  });

  it("the update pipeline awaits the async gate instead", () => {
    const pipeline = readFileSync(fileURLToPath(new URL("../update-pipeline.ts", import.meta.url)), "utf-8");
    const extractedValidation = readFileSync(fileURLToPath(new URL("../update-extracted-validation.ts", import.meta.url)), "utf-8");
    // `gateBuildAt(` would park the loop for up to BUILD_TIMEOUT_MS (5 min) on
    // the tarball path — the exact freeze this conversion exists to remove.
    expect(pipeline).not.toMatch(/\bgateBuildAt\(/);
    expect(extractedValidation).toMatch(/await gateBuildAtAsync\(/);
    // Rolling assets carry tracked source, not desktop/dist. The candidate
    // must compile desktop/src before the updater is allowed to copy it live.
    expect(extractedValidation).toMatch(/await runDesktopTscBuildAsync\(extractDir,/);
  });
});

// ── The reason gateBuildAt had to stop being synchronous ─────────────────────
describe("event-loop occupancy", () => {
  it("gateBuildAtAsync lets timers fire while npm runs", async () => {
    const { dir } = registerTree(`node -e "setTimeout(function () {}, 1000)"`);
    let ticks = 0;
    const timer = setInterval(() => { ticks++; }, 20);
    try { await gateBuildAtAsync(dir); } finally { clearInterval(timer); }
    // execSync scored 0 here for the whole npm run — up to BUILD_TIMEOUT_MS.
    expect(ticks).toBeGreaterThan(5);
  }, 120_000);
});

// ── What a failed gate says ─────────────────────────────────────────────────
// 2026-12-05: an update was rejected as "build gate failed: > local-agent-x@0.5.13
// build:runtime ...": the summary kept the first 600 characters (npm's header),
// and a build the 5-minute ceiling killed read as a failed one. The same build
// on the same commit passed in 125 s on a quiet machine.
describe("gate failure detail", () => {
  it("keeps tsc's errors, which it writes to stdout, beside npm's stderr", async () => {
    const { dir } = registerTree(`node -e "console.log('src/a.ts(3,1): error TS2304: Cannot find name x.'); console.error('npm error Lifecycle script build failed'); process.exit(2)"`);
    const r = await gateBuildAtAsync(dir);
    expect(r.ok).toBe(false);
    expect(r.detail).toContain("error TS2304");
    expect(r.detail).toContain("Lifecycle script build failed");
  }, 120_000);

  it("a build stopped at the ceiling fails and says it was stopped, not that the code is wrong", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    try {
      const { dir } = registerTree(`node -e "console.log('compiling...'); setInterval(function () {}, 1000)"`);
      const run = gateBuildAtAsync(dir);
      await vi.waitFor(() => expect(vi.getTimerCount()).toBeGreaterThan(0));
      vi.advanceTimersByTime(BUILD_TIMEOUT_MS);
      const r = await run;
      expect(r.ok).toBe(false);
      expect(r.detail).toMatch(/build stopped after \d+ min without finishing: no verdict on the code \(a busy or slow machine, or a command that hung\)$/);
    } finally { vi.useRealTimers(); }
  }, 120_000);

  it("a command that ended on its own is not called stopped", () => {
    expect(gateFailureDetail({ ok: false, durationMs: 1, stdout: "out", stderr: "err" }, "build")).toBe("out\nerr");
    expect(gateFailureDetail({ ok: false, durationMs: 1, stdout: "", stderr: "" }, "npm ci")).toBe("npm ci failed (no output)");
  });

  it("a summary cut to fit keeps the end, where the error is", () => {
    const detail = `> local-agent-x@0.5.13 build:runtime
${"x".repeat(2000)}
error TS2304: Cannot find name x.`;
    const cut = gateDetailTail(detail);
    expect(cut.length).toBeLessThanOrEqual(601);
    expect(cut.endsWith("error TS2304: Cannot find name x.")).toBe(true);
    expect(gateDetailTail("short")).toBe("short");
  });

  it("the ceiling leaves room for a slow machine's update build (125 s quiet, past 5 min while busy)", () => {
    expect(BUILD_TIMEOUT_MS).toBeGreaterThanOrEqual(10 * 60_000);
  });
});

// ── The smoke gate against a stand-in probe ─────────────────────────────────
// Every case leaves the rest of the probe healthy, so only the answer under
// test can be what the gate refuses.
const SMOKE_TOKEN = "made-up-probe-token";
const HEALTH_PATHS = ["/api/health", "/api/tools/stats", "/api/sessions"];

interface SeenRequest { method?: string; path?: string; headers: IncomingHttpHeaders; body: string }
type Answer = (res: ServerResponse) => void;

const probes: Server[] = [];

afterEach(async () => {
  vi.restoreAllMocks();
  for (const probe of probes.splice(0)) {
    const closed = new Promise<void>((done) => probe.close(() => done()));
    probe.closeAllConnections();
    await closed;
  }
});

const answerWith = (status: number, body: string, headers: Record<string, string> = {}): Answer =>
  (res) => { res.writeHead(status, headers).end(body); };

/** The chat route's stream, written by the route's own helpers. `ends: false`
 *  leaves it open, as a live turn's is. */
const streamOf = (events: ServerEvent[], { ends = true } = {}): Answer => (res) => {
  const close = openEventStream(res, {});
  for (const event of events) sseWrite(res, event);
  if (ends) close();
  else res.on("close", close);
};

const USAGE = { promptTokens: 0, completionTokens: 0, totalTokens: 0 };
const DONE: ServerEvent = { type: "done", usage: USAGE };

/** A reply whose stream is still open: the gate must not wait for the turn to end. */
const streamReply = streamOf([{ type: "stream", delta: "pong" }], { ends: false });

/** Listens on a port the OS assigns; a path with no answer here is a 404. */
async function startProbe(answers: Record<string, Answer>): Promise<{ port: number; seen: SeenRequest[] }> {
  const seen: SeenRequest[] = [];
  const table: Record<string, Answer> = {
    "/api/chat": streamReply,
    ...Object.fromEntries(HEALTH_PATHS.map((path) => [path, answerWith(200, "{}")])),
    ...answers,
  };
  const probe = createServer((req, res) => {
    let body = "";
    req.on("data", (chunk: Buffer) => { body += chunk.toString(); });
    req.on("end", () => {
      seen.push({ method: req.method, path: req.url, headers: req.headers, body });
      (table[req.url ?? ""] ?? answerWith(404, "no such route"))(res);
    });
  });
  probes.push(probe);
  await new Promise<void>((ready, failed) => {
    probe.once("error", failed);
    probe.listen(0, "127.0.0.1", () => ready());
  });
  return { port: (probe.address() as AddressInfo).port, seen };
}

describe("smoke gate", () => {
  it("passes a probe that streams a reply and answers its health endpoints", async () => {
    const { port, seen } = await startProbe({});
    const r = await gateSmoke(port, SMOKE_TOKEN);

    expect(r).toMatchObject({ ok: true, skipped: false });
    expect(r.detail).toContain("chat replied");
    expect(seen.slice(1).map((q) => `${q.method} ${q.path}`)).toEqual(HEALTH_PATHS.map((path) => `GET ${path}`));
    for (const q of seen) expect(q.headers.authorization).toBe(`Bearer ${SMOKE_TOKEN}`);
  });

  it("pings the chat route: a POST with the token it was given and a JSON message", async () => {
    const { port, seen } = await startProbe({});
    await gateSmoke(port, SMOKE_TOKEN);

    expect(seen[0]).toMatchObject({ method: "POST", path: "/api/chat" });
    expect(seen[0].headers.authorization).toBe(`Bearer ${SMOKE_TOKEN}`);
    expect(seen[0].headers["content-type"]).toContain("application/json");
    const sent = JSON.parse(seen[0].body) as { message?: unknown };
    expect(sent.message).toEqual(expect.stringMatching(/\S/));
  });

  it.each([
    [404, "the chat route is missing"],
    [401, "the token is wrong"],
    [403, "the caller is refused"],
    [400, "the request is malformed"],
    [500, "the agent loop crashed"],
    [302, "a redirect that names no destination"],
  ])("refuses a chat route that answers %i, though the body is as long as a reply", async (status, why) => {
    const { port } = await startProbe({ "/api/chat": answerWith(status, `${why}. ${"x".repeat(200)}`) });
    const r = await gateSmoke(port, SMOKE_TOKEN);

    expect(r).toMatchObject({ ok: false, skipped: false });
    expect(r.detail).toContain(String(status));
    expect(r.detail).toContain(why);
  });

  it("refuses a chat route that redirects, even to a page that holds a reply", async () => {
    const { port, seen } = await startProbe({
      "/api/chat": answerWith(302, "", { Location: "/moved" }),
      "/moved": streamReply,
    });
    const r = await gateSmoke(port, SMOKE_TOKEN);

    expect(seen.map((q) => q.path)).toEqual(["/api/chat"]);
    expect(r).toMatchObject({ ok: false, skipped: false });
    expect(r.detail).toContain("302");
  });

  it("refuses a turn that ends in an error, and says which", async () => {
    const message = "Claude isn't authenticated: the sign-in has expired";
    const { port } = await startProbe({ "/api/chat": streamOf([{ type: "error", message }, DONE]) });
    const r = await gateSmoke(port, SMOKE_TOKEN);

    expect(r).toMatchObject({ ok: false, skipped: false });
    expect(r.detail).toContain(message);
  });

  // The chat repairs its shown text at the turn's end, error line included.
  it("does not take the error line re-sent as the chat's text for a reply", async () => {
    const { port } = await startProbe({
      "/api/chat": streamOf([{ type: "error", message: "provider down" }, { type: "stream", replace: true, text: "Error: provider down" }, DONE]),
    });
    const r = await gateSmoke(port, SMOKE_TOKEN);

    expect(r.ok).toBe(false);
    expect(r.detail).toContain("provider down");
  });

  it.each<[string, Answer]>([
    ["only a heartbeat", (res) => { res.writeHead(200, { "Content-Type": "text/event-stream" }).end(": heartbeat\n\n".repeat(20)); }],
    ["a turn that starts and ends without a word", streamOf([
      { type: "user_message", text: "ping, as every device viewing the chat shows it" },
      { type: "reasoning", delta: "The user sent a ping, so I should answer it." },
      { type: "stream", delta: "\n\n" },
      DONE,
    ])],
    ["a web page", answerWith(200, `<html><body>${"Welcome. ".repeat(40)}</body></html>`, { "Content-Type": "text/html" })],
    ["a JSON body", answerWith(200, JSON.stringify({ type: "stream", delta: "pong" }), { "Content-Type": "application/json" })],
  ])("refuses a 200 that holds %s", async (_what, answer) => {
    const { port } = await startProbe({ "/api/chat": answer });
    const r = await gateSmoke(port, SMOKE_TOKEN);

    expect(r).toMatchObject({ ok: false, skipped: false });
    expect(r.detail).toContain("without a word from the assistant");
  });

  it.each<[string, ServerEvent[]]>([
    ["after an error the turn recovered from", [{ type: "error", message: "overloaded" }, { type: "stream", delta: "pong" }, DONE]],
    ["sent whole", [{ type: "stream", replace: true, text: "pong" }, DONE]],
    ["given as wrap_up's recap", [
      { type: "tool_end", toolName: "wrap_up", result: "ok", allowed: true, metadata: { wrapUp: { recap: "pong" } } }, DONE,
    ]],
  ])("takes a reply %s", async (_how, events) => {
    const { port } = await startProbe({ "/api/chat": streamOf(events) });
    expect(await gateSmoke(port, SMOKE_TOKEN)).toMatchObject({ ok: true, skipped: false });
  });

  it("gives up on a turn that only ever sends heartbeats", async () => {
    const ceiling = new AbortController();
    vi.spyOn(AbortSignal, "timeout").mockReturnValue(ceiling.signal);
    const { port } = await startProbe({
      "/api/chat": (res) => {
        res.writeHead(200, { "Content-Type": "text/event-stream" });
        res.write(": heartbeat\n\n".repeat(20), () => {
          setTimeout(() => ceiling.abort(new DOMException("ceiling reached", "TimeoutError")), 50);
        });
      },
    });
    const r = await gateSmoke(port, SMOKE_TOKEN);

    expect(r).toMatchObject({ ok: false, skipped: false });
    expect(r.detail).toContain("ceiling reached");
  });

  it("takes a reply that arrives in pieces", async () => {
    const { port } = await startProbe({ "/api/chat": streamOf([{ type: "stream", delta: "po" }, { type: "stream", delta: "ng" }, DONE]) });
    expect(await gateSmoke(port, SMOKE_TOKEN)).toMatchObject({ ok: true, skipped: false });
  });

  it("refuses words that are not the model's, and quotes them", async () => {
    const { port } = await startProbe({ "/api/chat": streamOf([{ type: "stream", delta: "The model returned nothing. Try again." }, DONE]) });
    const r = await gateSmoke(port, SMOKE_TOKEN);

    expect(r).toMatchObject({ ok: false, skipped: false });
    expect(r.detail).toContain("The model returned nothing");
  });

  it("refuses a 200 with nothing in it", async () => {
    const { port } = await startProbe({ "/api/chat": answerWith(200, "") });
    const r = await gateSmoke(port, SMOKE_TOKEN);

    expect(r).toMatchObject({ ok: false, skipped: false });
    expect(r.detail).toMatch(/empty/);
  });

  it.each(HEALTH_PATHS)("refuses a probe that chats but whose %s fails", async (path) => {
    const { port } = await startProbe({ [path]: answerWith(500, "broken") });
    const r = await gateSmoke(port, SMOKE_TOKEN);

    expect(r).toMatchObject({ ok: false, skipped: false });
    expect(r.detail).toContain(path);
    expect(r.detail).toContain("500");
  });

  it.each(HEALTH_PATHS)("refuses a probe whose %s redirects to a page that answers", async (path) => {
    const { port } = await startProbe({ [path]: answerWith(302, "", { Location: "/moved" }), "/moved": answerWith(200, "{}") });
    const r = await gateSmoke(port, SMOKE_TOKEN);

    expect(r.ok).toBe(false);
    expect(r.detail).toContain(`${path} returned 302`);
  });

  // The abort comes the moment the probe has the request, so nothing here
  // waits on a clock.
  it("gives up when its caller aborts on a probe that never answers", async () => {
    const caller = new AbortController();
    const { port } = await startProbe({ "/api/chat": () => { caller.abort(); } });
    const r = await gateSmoke(port, SMOKE_TOKEN, caller.signal);

    expect(r).toMatchObject({ ok: false, skipped: false });
    expect(r.detail).toMatch(/abort/i);
    expect(r.durationMs).toBeLessThan(SMOKE_TIMEOUT_MS);
  });

  it.each([
    ["without a caller's signal, as an update runs it", undefined],
    ["beside a caller's signal, as a self-edit runs it", new AbortController().signal],
  ])("gives up at its own ceiling %s", async (_what, callerSignal) => {
    const ceiling = new AbortController();
    const timeout = vi.spyOn(AbortSignal, "timeout").mockReturnValue(ceiling.signal);
    const { port } = await startProbe({
      "/api/chat": () => { ceiling.abort(new DOMException("ceiling reached", "TimeoutError")); },
    });
    const r = await gateSmoke(port, SMOKE_TOKEN, callerSignal);

    expect(timeout).toHaveBeenCalledWith(SMOKE_TIMEOUT_MS);
    expect(r).toMatchObject({ ok: false, skipped: false });
    expect(r.detail).toContain("ceiling reached");
  });
});

// ── Stopping the probe ───────────────────────────────────────────────────────
describe("killProbe", () => {
  // No pid, so nothing on this machine is signalled: the kill lands on `kill`.
  function standInProbe(state: { exitCode?: number | null; signalCode?: NodeJS.Signals | null } = {}) {
    const kill = vi.fn();
    const proc = Object.assign(new EventEmitter(), { exitCode: null, signalCode: null, ...state, kill });
    return { proc: proc as unknown as ChildProcess, kill };
  }

  /** Whether `work` has finished after `ms` of stood-in time. */
  async function finishesWithin(work: Promise<void>, ms: number): Promise<boolean> {
    let finished = false;
    void work.then(() => { finished = true; });
    await vi.advanceTimersByTimeAsync(ms);
    return finished;
  }

  beforeEach(() => { vi.useFakeTimers(); });
  afterEach(() => { vi.useRealTimers(); });

  it("goes on after its time limit when the killed probe never reports an exit", async () => {
    const { proc, kill } = standInProbe();
    const killed = killProbe(proc);

    expect(await finishesWithin(killed, PROBE_EXIT_WAIT_MS - 1)).toBe(false);
    expect(await finishesWithin(killed, 1)).toBe(true);
    expect(kill).toHaveBeenCalledWith("SIGKILL");
  });

  it("goes on the moment the probe exits, and leaves no timer behind", async () => {
    const { proc } = standInProbe();
    const killed = killProbe(proc);
    proc.emit("exit", null, "SIGKILL");

    expect(await finishesWithin(killed, 0)).toBe(true);
    expect(vi.getTimerCount()).toBe(0);
  });

  it.each([
    ["with a code", { exitCode: 1 }],
    ["by a signal, which leaves no code", { signalCode: "SIGKILL" as const }],
  ])("waits for nothing when the probe already ended %s", async (_how, state) => {
    const { proc, kill } = standInProbe(state);

    expect(await finishesWithin(killProbe(proc), 0)).toBe(true);
    expect(kill).not.toHaveBeenCalled();
  });
});
