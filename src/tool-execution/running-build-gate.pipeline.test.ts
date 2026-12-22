// The running-build gate through the one real entry (executeToolCalls): a
// chat's write into a project whose build is running is refused before the
// file is touched, and goes through once the build is no longer running.
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const running = vi.hoisted(() => ({ builds: [] as Array<{ opId: string; projectDir: string; sessionId: string; startedAt: number }> }));
vi.mock("../auto-build/orchestrator/manager.js", () => ({ listActive: () => running.builds }));

import { SecurityLayer } from "../security/index.js";
import { setSessionWorkRoot, clearSessionWorkRoot } from "../workspace/paths.js";
import { dispatchOne } from "./dispatch-one.test-helper.js";
import { startAriKernel, stopAriKernel } from "../ari-kernel/lifecycle.js";
import { writeTool } from "../tools/read-write-tools.js";

const SESSION = "chat-running-build-gate-test";
let dir: string;
let project: string;
let security: SecurityLayer;
const prevDir = process.env.LAX_DATA_DIR;
const prevKey = process.env.LAX_AUDIT_KEY;
beforeAll(async () => {
  dir = realpathSync(mkdtempSync(join(tmpdir(), "lax-running-build-gate-")));
  project = join(dir, "Space Explorer");
  mkdirSync(join(project, "src"), { recursive: true });
  mkdirSync(join(project, "spec"), { recursive: true });
  process.env.LAX_DATA_DIR = join(dir, "data");
  process.env.LAX_AUDIT_KEY = "test-running-build-gate-key-0123456789";
  await startAriKernel(join(dir, "ari-audit.db"), "workspace-assistant", true);
  security = new SecurityLayer(join(dir, "workspace"), "common");
  security.addAllowedPath(project, SESSION);
  setSessionWorkRoot(SESSION, project);
});
afterAll(() => {
  stopAriKernel();
  clearSessionWorkRoot(SESSION);
  if (prevDir === undefined) delete process.env.LAX_DATA_DIR; else process.env.LAX_DATA_DIR = prevDir;
  if (prevKey === undefined) delete process.env.LAX_AUDIT_KEY; else process.env.LAX_AUDIT_KEY = prevKey;
  rmSync(dir, { recursive: true, force: true });
});

const write = (id: string, path: string) => dispatchOne(
  { id, name: "write", args: { path, content: "export const ship = 1;\n" } },
  { toolMap: new Map([["write", writeTool]]), security, sessionId: SESSION, callContext: "delegated" },
);

describe("a chat's write while its project's build runs", () => {
  it("is refused before the file is touched, then goes through once the build has stopped", async () => {
    const file = join(project, "src", "ship.ts");
    running.builds = [{ opId: "op-build-9", projectDir: project, sessionId: SESSION, startedAt: Date.now() }];
    const refused = await write("w1", file);
    expect(refused.status).toBe("blocked");
    expect(refused.metadata?.layer).toBe("app-build");
    expect(refused.content).toContain("op-build-9");
    expect(existsSync(file)).toBe(false);

    running.builds = [];
    const written = await write("w2", file);
    expect(written.status ?? "ok").toBe("ok");
    expect(readFileSync(file, "utf8")).toContain("export const ship = 1;");
  });

  it("still writes the project's spec folder while the build runs", async () => {
    const ledger = join(project, "spec", "ledger.md");
    running.builds = [{ opId: "op-build-9", projectDir: project, sessionId: SESSION, startedAt: Date.now() }];
    const written = await dispatchOne(
      { id: "w3", name: "write", args: { path: ledger, content: "## Decisions\n" } },
      { toolMap: new Map([["write", writeTool]]), security, sessionId: SESSION, callContext: "delegated" },
    );
    running.builds = [];
    expect(written.status ?? "ok").toBe("ok");
    expect(existsSync(ledger)).toBe(true);
  });
});
