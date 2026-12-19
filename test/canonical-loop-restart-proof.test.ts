import { spawn } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { createServer } from "node:net";
import { availableParallelism, tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it, vi, type TestContext } from "vitest";

// Every case spawns real "persist" then "resume" child processes; the
// fixture's own recovery deadline alone is 15s (canonical-loop-restart-
// worker.ts), so the global 15s testTimeout would clip an otherwise-
// succeeding run before the child even gets to report. See that fixture's
// comment for the measured CI-vs-local speed evidence behind these numbers.
// How many cases run at once is sized to the machine: each child cold-starts
// AriKernel and the canonical loop, so five at once on a 4-core CI runner
// starved the recovery worker past the fixture's 15s deadline
// ("state=queued"), and five at once failed one case even on a 24-core box.
// Eight cores per case; one at a time on a small runner.
vi.setConfig({ testTimeout: 40_000, maxConcurrency: Math.max(1, Math.min(5, Math.floor(availableParallelism() / 8))) });

const fixture = join(dirname(fileURLToPath(import.meta.url)), "fixtures", "canonical-loop-restart-worker.ts");

interface ChildRun { status: number | null; stdout: string; stderr: string }
type Run = (action: "persist" | "resume", opId: string, mutation?: string) => Promise<ChildRun>;

/** A port the OS says is free now. The worker's fake model server binds it
 *  in both the persist and the resume child, so each case needs its own. */
function freePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const probe = createServer();
    probe.once("error", reject);
    probe.listen(0, "127.0.0.1", () => {
      const address = probe.address();
      probe.close(() => (address && typeof address === "object" ? resolve(address.port) : reject(new Error("no port"))));
    });
  });
}

/** Each case gets its own data dir, ledger and port, so cases run side by
 *  side where the cores allow: one at a time, the 14 cases' 28 children were
 *  seven minutes. The
 *  cleanup is the test's own (its context): under describe.concurrent the
 *  global onTestFinished attaches to whichever case is current. */
async function restartCase({ onTestFinished }: TestContext): Promise<Run> {
  const dataDir = mkdtempSync(join(tmpdir(), "canonical-restart-proof-"));
  const ledger = join(dataDir, "external-side-effects.jsonl");
  const port = await freePort();
  onTestFinished(() => rmSync(dataDir, { recursive: true, force: true }));
  return (action, opId, mutation = "") => new Promise((resolve, reject) => {
    // cwd must stay the repo so node can resolve the bare `tsx` specifier; the
    // fixture chdirs itself into the temp data dir before any product code runs.
    const child = spawn(process.execPath, ["--import=tsx", fixture, action, opId, ledger, mutation, String(port)], {
      cwd: process.cwd(),
      env: {
        ...process.env,
        LAX_DATA_DIR: dataDir,
        LAX_DISABLE_BACKGROUND_JOBS: "1",
        LAX_DISABLE_OS_KEYCHAIN: "1",
        OLLAMA_CLOUD_API_KEY: "restart-cloud-secret",
      },
      // Must clear the fixture's own internal recovery deadline (15s) with
      // room to spare, or a genuinely-slow-but-still-progressing child gets
      // SIGTERM'd before it can report its own clean pass/fail.
      timeout: 30_000,
      windowsHide: true,
    });
    let stdout = "";
    let stderr = "";
    child.stdout.setEncoding("utf8").on("data", (chunk: string) => { stdout += chunk; });
    child.stderr.setEncoding("utf8").on("data", (chunk: string) => { stderr += chunk; });
    child.once("error", reject);
    child.once("close", (status) => resolve({ status, stdout, stderr }));
  });
}

function childResult<T>(stdout: string): T {
  const marker = stdout.lastIndexOf("@@RESULT@@");
  if (marker < 0) throw new Error(`child result marker missing: ${stdout}`);
  return JSON.parse(stdout.slice(marker + "@@RESULT@@".length)) as T;
}

describe.concurrent("canonical delegated recovery across a process restart", () => {
  it("continues the next turn without duplicating a committed side effect", async (context) => {
    const run = await restartCase(context);
    const opId = "op_process_restart_proof";
    const processA = await run("persist", opId);
    expect(processA.status, processA.stderr).toBe(0);
    expect(childResult<{ state: string; turns: number }>(processA.stdout)).toEqual({
      state: "running",
      turns: 1,
    });

    const processB = await run("resume", opId);
    expect(processB.status, processB.stderr).toBe(0);
    const recovered = childResult<{
      state: string;
      attemptCount: number;
      runtimeDescriptor: unknown;
      model: string;
      canonicalSessionId: string;
      trackedSessionDuringResume: string;
      trackedSessionAfterTerminal?: string;
      requestModels: string[];
      requestPaths: string[];
      dispatcherCalls: number;
      persistedToolResults: number;
      turnIndexes: number[];
      firstTurnToolSummary: unknown;
      finalProviderState: unknown;
      sideEffectCount: number;
      leaseOwner: null;
      leaseExpiresAt: null;
    }>(processB.stdout);

    expect(recovered).toMatchObject({
      state: "succeeded",
      attemptCount: 1,
      runtimeDescriptor: {
        kind: "delegated-op",
        adapter: "provider-exact",
        provider: "local",
        credentialProvider: "local",
        authSource: "sentinel",
        model: "restart-proof-model",
        runtime: "openai-compat",
        target: { kind: "local-config" },
        sessionId: "session-across-restart",
        integrity: { scheme: "hmac-sha256-v1" },
      },
      model: "restart-proof-model",
      canonicalSessionId: "session-across-restart",
      requestModels: ["restart-proof-model"],
      requestPaths: ["/v1/chat/completions"],
      dispatcherCalls: 0,
      persistedToolResults: 1,
      turnIndexes: [0, 1],
      firstTurnToolSummary: [
        { tool: "write", argsHash: "hash-1", resultStatus: "ok", durationMs: 3 },
      ],
      sideEffectCount: 1,
      leaseOwner: null,
      leaseExpiresAt: null,
    });
    expect(recovered.trackedSessionAfterTerminal).toBeUndefined();
  });

  it("ignores provider/model settings changes and resumes the persisted local runtime", async (context) => {
    const run = await restartCase(context);
    const opId = "op_process_restart_settings_changed";
    expect((await run("persist", opId)).status).toBe(0);
    const resumed = await run("resume", opId, "settings-changed");
    expect(resumed.status, resumed.stderr).toBe(0);
    expect(childResult<{ model: string; requestModels: string[] }>(resumed.stdout)).toMatchObject({
      model: "restart-proof-model",
      requestModels: ["restart-proof-model"],
    });
  });

  it("rehydrates the exact cloud credential source for a cloud model selected under Local", async (context) => {
    const run = await restartCase(context);
    const opId = "op_process_restart_local_picker_cloud";
    expect((await run("persist", opId, "cloud-runtime")).status).toBe(0);
    const resumed = await run("resume", opId, "settings-changed-cloud");
    expect(resumed.status, resumed.stderr).toBe(0);
    const recovered = childResult<{
      runtimeDescriptor: { provider: string; credentialProvider: string };
      requestModels: string[];
      authorizationHeaders: string[];
    }>(resumed.stdout);
    expect(recovered.runtimeDescriptor).toMatchObject({ provider: "local", credentialProvider: "ollama-cloud" });
    expect(recovered.requestModels).toEqual(["restart-proof-model"]);
    expect(recovered.authorizationHeaders).toEqual(["Bearer restart-cloud-secret"]);
  });

  it("rehydrates a secrets-store credential inside the recovered execution worker", async (context) => {
    const run = await restartCase(context);
    const opId = "op_process_restart_secrets_store";
    expect((await run("persist", opId, "secrets-runtime")).status).toBe(0);
    const resumed = await run("resume", opId, "secrets-runtime");
    expect(resumed.status, resumed.stderr).toBe(0);
    expect(childResult<{ authorizationHeaders: string[] }>(resumed.stdout).authorizationHeaders)
      .toEqual(["Bearer restart-store-secret"]);
  });

  it("keeps a dynamically registered tool surface on exact in-process recovery", async (context) => {
    const run = await restartCase(context);
    const opId = "op_process_restart_plugin_surface";
    expect((await run("persist", opId, "plugin-runtime")).status).toBe(0);
    const resumed = await run("resume", opId, "plugin-runtime");
    expect(resumed.status, resumed.stderr).toBe(0);
    expect(childResult<{ state: string; executionBackendId: string }>(resumed.stdout)).toMatchObject({
      state: "succeeded",
      executionBackendId: "in-process",
    });
  });

  it("detects a replay-from-zero mutation through the committing dispatcher", async (context) => {
    const run = await restartCase(context);
    const opId = "op_process_restart_mutation";
    expect((await run("persist", opId)).status).toBe(0);

    const mutated = await run("resume", opId, "replay-from-zero");
    expect(mutated.status, `stdout=${mutated.stdout}\nstderr=${mutated.stderr}`).not.toBe(0);
    expect(mutated.stderr).toContain("duplicate committing side effect detected: count=2");
  });

  it.for([
    ["wrong-model", "restart recovery did not succeed: state=failed"],
    ["wrong-runtime", "restart recovery did not succeed: state=failed"],
    ["missing-model", "restart recovery did not succeed: state=failed"],
    ["missing-provider", "restart recovery did not succeed: state=failed"],
    ["wrong-provider", "restart recovery did not succeed: state=failed"],
    ["missing-runtime", "restart recovery did not succeed: state=failed"],
    ["missing-credential-provider", "restart recovery did not succeed: state=failed"],
    ["wrong-credential-provider", "restart recovery did not succeed: state=failed"],
  ])("rejects an independent %s mutation before continuation", async ([mutation, expectedError], context) => {
    const run = await restartCase(context);
    const opId = `op_process_restart_${mutation}`;
    expect((await run("persist", opId)).status).toBe(0);

    const mutated = await run("resume", opId, mutation);
    expect(mutated.status).not.toBe(0);
    expect(mutated.stderr).toContain(expectedError);
  });
});
