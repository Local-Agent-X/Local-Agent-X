// registerDevServer stops the app's running dev server and reclaims its port,
// then starts the new one synchronously, which a Windows cage still proving its
// fence or still granting its sandbox user refuses. The app_serve_* tools can
// wait, so they wait for the cage first, and when it is still not ready they
// say why without calling registerDevServer: the running server is left alone.
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { beforeEach, describe, expect, it, vi } from "vitest";

type RegisterInput = Parameters<typeof import("./dev-server.js").registerDevServer>[0];

const seam = vi.hoisted(() => ({
  events: [] as string[],
  registered: [] as RegisterInput[],
  registerError: null as string | null,
  cageReady: Promise.resolve(),
  cageFailure: null as Error | null,
  proofPending: false,
}));
vi.mock("./caged-spawn.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./caged-spawn.js")>()),
  // As the real wait: an abort ends it at once and the caller reads its signal.
  awaitCageReady: async (signal?: AbortSignal) => {
    seam.events.push("cage");
    await Promise.race([seam.cageReady, new Promise<void>((r) => signal?.addEventListener("abort", () => r(), { once: true }))]);
    if (seam.cageFailure && !signal?.aborted) throw seam.cageFailure;
  },
}));
vi.mock("../sandbox/index.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../sandbox/index.js")>();
  return { ...actual, getSandboxStatus: () => ({ ...actual.getSandboxStatus(), proofPending: seam.proofPending }) };
});
vi.mock("./dev-server.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./dev-server.js")>()),
  registerDevServer: (input: RegisterInput) => {
    seam.events.push(`register:${input.appId}`);
    seam.registered.push(input);
    if (seam.registerError) return { ok: false as const, error: seam.registerError };
    return { ok: true as const, connector: `dev-${input.appId}`, sessionId: "s1", port: input.port, cwd: input.cwd ?? "", restarted: true, kind: input.kind ?? "backend" };
  },
  stopDevServer: () => { seam.events.push("stop"); },
}));
vi.mock("./dev-server-readiness.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./dev-server-readiness.js")>()),
  waitForBackend: async () => ({ status: "listening" as const }),
}));

import { SANDBOX_STILL_CHECKING } from "../sandbox/index.js";
import { WinCageGrantFailedError } from "../sandbox/win-cage-grants.js";
import { appServeBackendTool, appServeFrontendTool } from "./dev-server-tools.js";

const prevMode = process.env.LAX_SANDBOX;
beforeEach(() => {
  // The real status underneath stays on the host; only proofPending is modelled.
  process.env.LAX_SANDBOX = "host";
  seam.events = [];
  seam.registered = [];
  seam.registerError = null;
  seam.cageReady = Promise.resolve();
  seam.cageFailure = null;
  seam.proofPending = false;
  return () => { if (prevMode === undefined) delete process.env.LAX_SANDBOX; else process.env.LAX_SANDBOX = prevMode; };
});

const backend = (signal?: AbortSignal) => appServeBackendTool.execute({ app_id: "notes", command: "node server.js", port: 5180 }, signal);
const frontend = () => appServeFrontendTool.execute({ app_id: "spa", command: "npm run dev", port: 5181 });
const tick = () => new Promise((r) => setTimeout(r, 20));

describe("app_serve_* wait for the shell cage before replacing a running server", () => {
  it("app_serve_backend registers only once the cage is ready", async () => {
    let release!: () => void;
    seam.cageReady = new Promise<void>((r) => { release = r; });
    const run = backend();
    await tick();
    expect(seam.events).toEqual(["cage"]);
    release();
    expect((await run).isError).toBeFalsy();
    expect(seam.events).toEqual(["cage", "register:notes"]);
  });

  it("app_serve_frontend registers only once the cage is ready", async () => {
    let release!: () => void;
    seam.cageReady = new Promise<void>((r) => { release = r; });
    const run = frontend();
    await tick();
    expect(seam.events).toEqual(["cage"]);
    release();
    expect((await run).isError).toBeFalsy();
    expect(seam.events).toEqual(["cage", "register:spa"]);
  });

  it("grants that failed: the latched reason, and nothing stopped", async () => {
    seam.cageFailure = new WinCageGrantFailedError("the helper exited with 5: Access is denied.");
    for (const [run, label] of [[backend, "backend"], [frontend, "frontend dev server"]] as const) {
      seam.events = [];
      const r = await run();
      expect(r.isError).toBe(true);
      expect(String(r.content)).toMatch(new RegExp(`^Could not start ${label}: The Windows shell cage could not give its sandbox user access .*\\(the helper exited with 5: Access is denied\\.\\).*restarting the app also retries it\\. Nothing was stopped or started\\.$`));
      expect(seam.events).toEqual(["cage"]);
    }
  });

  it("a proof that outlasted the wait: retry later, and nothing stopped", async () => {
    seam.proofPending = true;
    for (const [label, run] of [["backend", backend], ["frontend dev server", frontend]] as const) {
      seam.events = [];
      expect(await run()).toEqual({
        isError: true, content: `Could not start ${label}: The Windows shell cage is still being verified; try again in a few seconds. Nothing was stopped or started.`,
        // A draft the owner approved goes back to their inbox, its yes not used up.
        metadata: { tryLater: SANDBOX_STILL_CHECKING },
      });
      expect(seam.events).toEqual(["cage"]);
    }
  });

  it("an abort during the wait stops and starts nothing", async () => {
    seam.cageReady = new Promise<void>(() => {});
    const controller = new AbortController();
    const run = backend(controller.signal);
    await tick();
    controller.abort();
    expect(await run).toEqual({ isError: true, content: "Could not start backend: Aborted; nothing was stopped or started." });
    expect(seam.events).toEqual(["cage"]);
  });
});

// The kind decides how the app is served: /apps/<id>/ is proxied to the dev
// server only for a frontend record (server/workspace-app-serving.ts).
describe("what app_serve_* register", () => {
  let appDir: string;
  beforeEach(() => {
    appDir = mkdtempSync(join(tmpdir(), "lax-serve-tools-"));
    return () => rmSync(appDir, { recursive: true, force: true });
  });
  const only = (): RegisterInput => {
    expect(seam.registered).toHaveLength(1);
    return seam.registered[0];
  };

  it("app_serve_frontend registers a frontend, and says the app's own URL serves it", async () => {
    const r = await frontend();
    expect(r.isError).toBeFalsy();
    expect(only()).toEqual({ appId: "spa", command: "npm run dev", port: 5181, kind: "frontend" });
    expect(String(r.content)).toContain("/apps/spa/");
  });

  it("app_serve_backend registers a backend", async () => {
    expect((await backend()).isError).toBeFalsy();
    expect(only()).toMatchObject({ appId: "notes", command: "node server.js", port: 5180 });
    // Sent without a kind, which registerDevServer reads as a backend.
    expect(only().kind ?? "backend").toBe("backend");
  });

  for (const tool of [appServeBackendTool, appServeFrontendTool]) {
    it(`${tool.name} registers a sanitised app id, never a path`, async () => {
      await tool.execute({ app_id: "../x y", command: "node server.js", port: 5182 });
      expect(only().appId).toBe("---x-y");
    });

    it(`${tool.name} passes a given cwd through and leaves an omitted one to the registry`, async () => {
      await tool.execute({ app_id: "a", command: "node server.js", port: 5182, cwd: appDir });
      await tool.execute({ app_id: "a", command: "node server.js", port: 5182 });
      expect(seam.registered.map((input) => input.cwd)).toEqual([appDir, undefined]);
    });

    it(`${tool.name} returns the registry's refusal as an error`, async () => {
      seam.registerError = "port 5182 is taken";
      const r = await tool.execute({ app_id: "a", command: "node server.js", port: 5182, cwd: appDir });
      expect(r.isError).toBe(true);
      expect(String(r.content)).toContain("port 5182 is taken");
      expect(seam.registered).toHaveLength(1);
    });
  }

  it("app_serve_frontend drops a leading install only once node_modules exists", async () => {
    const serve = () => appServeFrontendTool.execute({ app_id: "a", command: "npm install && npm run dev", port: 5183, cwd: appDir });
    await serve();
    mkdirSync(join(appDir, "node_modules"));
    await serve();
    expect(seam.registered.map((input) => input.command)).toEqual(["npm install && npm run dev", "npm run dev"]);
  });

  for (const command of [null, 42, undefined]) {
    it(`app_serve_frontend treats command ${command} as not given: the detected framework's command runs on the port`, async () => {
      writeFileSync(join(appDir, "package.json"), JSON.stringify({ devDependencies: { vite: "latest" } }));
      const r = await appServeFrontendTool.execute({ app_id: "a", command, port: 5184, cwd: appDir });
      expect(r.isError).toBeFalsy();
      expect(only().command).toMatch(/\bvite\b.*--port 5184\b/);
      expect(only().kind).toBe("frontend");
    });

    it(`app_serve_frontend treats command ${command} as not given: with no framework to detect it registers nothing`, async () => {
      const r = await appServeFrontendTool.execute({ app_id: "a", command, port: 5184, cwd: appDir });
      expect(r.isError).toBe(true);
      expect(String(r.content)).toMatch(/could not identify the frontend framework/);
      expect(seam.events).toEqual([]);
    });
  }
});
