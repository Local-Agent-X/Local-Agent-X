import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Readable } from "node:stream";

// The real status unless a test pins one (a Windows cage still proving its
// fence, or one whose grants failed, cannot be produced on every runner).
const pinned = vi.hoisted(() => ({
  status: null as Record<string, unknown> | null,
  cage: null as null | { grant: { grantPending?: true; grantFailure?: string } },
}));
vi.mock("../../sandbox/index.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../../sandbox/index.js")>();
  return {
    ...actual,
    getSandboxStatus: () => (pinned.status ? { ...actual.getSandboxStatus(), ...pinned.status } : actual.getSandboxStatus()),
    isGuardedUsable: () => (pinned.cage ? true : actual.isGuardedUsable()),
    winCageGrantView: () => (pinned.cage ? pinned.cage.grant : actual.winCageGrantView()),
  };
});
vi.mock("../../sandbox/win-cage.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../../sandbox/win-cage.js")>();
  return {
    ...actual,
    winCageStatus: () => (pinned.cage ? { helper: "C:\\ProgramData\\Local Agent X\\bin\\srt-win.exe", installed: true, detail: "Installed (modelled)." } : actual.winCageStatus()),
    winCageProofView: () => (pinned.cage ? { proofPending: false } : actual.winCageProofView()),
  };
});

import { getRuntimeConfig, loadConfig, setRuntimeConfig } from "../../config.js";
import { getSandboxStatus } from "../../sandbox/index.js";
import { handleSystemRoutes } from "./system.js";
import { askingTexts } from "../../autonomy/asking-rules-text.js";
import { loadAutonomyRulesProfile } from "../../autonomy/profile-store.js";

function makeReq(body?: unknown): Readable & { headers: Record<string, string> } {
  const chunks = body === undefined ? [] : [Buffer.from(JSON.stringify(body))];
  const req = Readable.from(chunks) as Readable & { headers: Record<string, string> };
  req.headers = {};
  return req;
}

function makeRes() {
  const res = {
    statusCode: 0,
    body: "",
    writeHead(status: number) { res.statusCode = status; return res; },
    end(chunk?: string) { if (chunk) res.body = chunk; return res; },
  };
  return res;
}

describe("sandbox status acknowledgement API", () => {
  let dataDir: string;
  let previousDataDir: string | undefined;
  let previousMode: string | undefined;
  let previousRuntime: ReturnType<typeof getRuntimeConfig>;

  beforeAll(() => {
    previousDataDir = process.env.LAX_DATA_DIR;
    previousMode = process.env.LAX_SANDBOX;
    previousRuntime = getRuntimeConfig();
    dataDir = mkdtempSync(join(tmpdir(), "lax-sandbox-route-"));
    process.env.LAX_DATA_DIR = dataDir;
    process.env.LAX_SANDBOX = "host";
    setRuntimeConfig(loadConfig());
  });

  afterAll(() => {
    setRuntimeConfig(previousRuntime);
    if (previousDataDir === undefined) delete process.env.LAX_DATA_DIR; else process.env.LAX_DATA_DIR = previousDataDir;
    if (previousMode === undefined) delete process.env.LAX_SANDBOX; else process.env.LAX_SANDBOX = previousMode;
    rmSync(dataDir, { recursive: true, force: true });
  });

  async function request(method: "GET" | "POST", body?: unknown, path = "/api/sandbox", role: Parameters<typeof handleSystemRoutes>[5] = "operator") {
    const req = makeReq(body);
    const res = makeRes();
    const broadcastAll = vi.fn();
    const ctx = { config: getRuntimeConfig(), dataDir, broadcastAll } as unknown as Parameters<typeof handleSystemRoutes>[4];
    const handled = await handleSystemRoutes(
      method,
      new URL(path, "http://127.0.0.1"),
      req as unknown as Parameters<typeof handleSystemRoutes>[2],
      res as unknown as Parameters<typeof handleSystemRoutes>[3],
      ctx,
      role,
    );
    return { handled, status: res.statusCode, body: JSON.parse(res.body) as Record<string, unknown>, broadcastAll };
  }

  it("requires owner consent for Agent in Command and broadcasts the saved profile", async () => {
    const path = "/api/autonomy/profile";
    const profile = "Agent in Command";
    expect((await request("POST", { profile: "Safe" }, path)).status).toBe(200);
    expect((await request("POST", { profile }, path)).status).toBe(400);
    expect((await request("POST", { profile, acceptedAgentInCommand: true }, path, "agent")).status).toBe(403);
    const enabled = await request("POST", { profile, acceptedAgentInCommand: true }, path);
    expect(enabled.status).toBe(200);
    expect(enabled.broadcastAll).toHaveBeenCalledWith({ type: "settings_changed", settings: { autonomyProfile: profile } });
    expect((await request("GET", undefined, path)).body.profile).toBe(profile);
    expect(loadAutonomyRulesProfile()).toBe("Safe");
    expect((await request("POST", { profile: "Power" }, path)).status).toBe(200);
    expect((await request("GET", undefined, path)).body.profile).toBe("Power");
  });

  it("hands the settings the words for what asks, to a reader too, and changes nothing", async () => {
    const texts = await request("GET", undefined, "/api/autonomy/texts", "agent");
    expect(texts.status).toBe(200);
    expect(texts.body).toEqual(JSON.parse(JSON.stringify(askingTexts())));
    expect(texts.broadcastAll).not.toHaveBeenCalled();
  });

  it("reports context-specific shell status", async () => {
    const response = await request("GET");
    expect(response.handled).toBe(true);
    expect(response.status).toBe(200);
    expect(response.body).toMatchObject({
      effectiveMode: "host",
      // A worker's shell runs where chat's does; an API run waits on the acknowledgement.
      delegatedShellAllowed: true,
      apiShellAllowed: false,
    });
  });

  it("acknowledges and revokes delegated/API host shell with broadcasts", async () => {
    const acknowledged = await request("POST", { acknowledgeUnconfinedHost: true });
    expect(acknowledged.status).toBe(200);
    expect(acknowledged.body).toMatchObject({
      unconfinedHostAcknowledged: true,
      delegatedShellAllowed: true,
      apiShellAllowed: true,
    });
    expect(acknowledged.broadcastAll).toHaveBeenCalledOnce();

    const revoked = await request("POST", { revokeUnconfinedHostAcknowledgement: true });
    expect(revoked.status).toBe(200);
    expect(revoked.body).toMatchObject({
      unconfinedHostAcknowledged: false,
      delegatedShellAllowed: true,
      apiShellAllowed: false,
    });
    expect(revoked.broadcastAll).toHaveBeenCalledOnce();
  });

  // Nothing runs unconfined while the Windows cage is being verified, and an
  // acknowledgement made then would outlive the proof.
  it("refuses an acknowledgement while the Windows cage is still being verified", async () => {
    pinned.status = { selectedMode: "guarded", effectiveMode: "host", confined: false, proofPending: true };
    try {
      const refused = await request("POST", { acknowledgeUnconfinedHost: true });
      expect(refused.status).toBe(409);
      expect(refused.body.error).toMatch(/^The Windows shell cage is still being verified; try again in a few seconds\./);
      expect(refused.broadcastAll).not.toHaveBeenCalled();
    } finally {
      pinned.status = null;
    }
    expect(getSandboxStatus().unconfinedHostAcknowledged).toBe(false);
  });

  // A latched grant failure refuses every caged command while the cage itself
  // still reads as proven and guarded; the status read must carry it.
  it("reports the Windows cage's grant failure alongside its install and proof", async () => {
    const realPlatform = process.platform;
    Object.defineProperty(process, "platform", { value: "win32" });
    pinned.status = { selectedMode: "guarded", effectiveMode: "guarded", confined: true, proofPending: false };
    const grantFailure = "The Windows shell cage could not give its sandbox user access to the workspace and the shell's own files (the helper exited with 5: Access is denied.), so it cannot run commands. Remove and reinstall the Windows network cage in Settings → Security to try again; restarting the app also retries it.";
    pinned.cage = { grant: { grantFailure } };
    try {
      const response = await request("GET");
      expect(response.status).toBe(200);
      expect(response.body).toMatchObject({ effectiveMode: "guarded", confined: true });
      expect(response.body.windowsCage).toEqual({
        helper: "C:\\ProgramData\\Local Agent X\\bin\\srt-win.exe", installed: true, detail: "Installed (modelled).",
        installable: true, proofPending: false, grantFailure,
      });
    } finally {
      Object.defineProperty(process, "platform", { value: realPlatform });
      pinned.status = null;
      pinned.cage = null;
    }
  });
});
