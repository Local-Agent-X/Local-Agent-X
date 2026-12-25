import { describe, it, expect, beforeEach, vi } from "vitest";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { getLaxDir } from "../lax-data-dir.js";
import { isAppAtRestSecretBasename } from "../security/secrets/index.js";
import { evaluateFileAccess } from "../security/layer/file-access.js";
import { CANARY_STORE_BASENAME } from "./canary-store.js";

const storeFile = (): string => join(getLaxDir(), CANARY_STORE_BASENAME);

/** The threat modules as a process that has just started would load them: the
 *  in-memory set is gone, the data dir is the one the last process left. */
async function freshProcess() {
  vi.resetModules();
  const engine = await import("./threat-engine.js");
  const canaries = await import("./canaries.js");
  const { CryptoAuditTrail } = await import("./audit-trail.js");
  canaries._setCanaryAuditTrail(new CryptoAuditTrail(mkdtempSync(join(tmpdir(), "lax-canary-store-audit-"))));
  let seq = 0;
  const engineFor = (sessionId: string) => new engine.ThreatEngine(join(tmpdir(), `lax-canary-store-${process.pid}-${seq++}`), sessionId);
  return { engineFor, getSessionCanaries: engine.getSessionCanaries };
}

describe("the canary set outlives the process", () => {
  beforeEach(() => { rmSync(storeFile(), { force: true }); });

  it("a chat's canary block is the same after a restart, so its cached conversation is still readable", async () => {
    const before = (await freshProcess()).engineFor("store-chat").getCanaryBlock();
    const after = (await freshProcess()).engineFor("store-chat").getCanaryBlock();
    expect(after).toBe(before);
    expect((await freshProcess()).engineFor("store-another-chat").getCanaryBlock()).toBe(before);
  });

  it("a breach still burns the set, and the next process embeds the new one, never the leaked one", async () => {
    const first = await freshProcess();
    const breached = first.engineFor("store-breached");
    const leaked = first.getSessionCanaries("store-breached");
    expect(breached.checkOutput(`leaked ${leaked[0]}`)).not.toBeNull();
    breached.approveRecovery("reviewed");
    const fresh = first.getSessionCanaries("store-breached");
    for (const token of leaked) expect(fresh).not.toContain(token);

    const next = await freshProcess();
    const block = next.engineFor("store-after-restart").getCanaryBlock();
    for (const token of fresh) expect(block).toContain(token);
    for (const token of leaked) expect(block).not.toContain(token);
  });

  it.each([
    ["empty strings, which would match every reply", JSON.stringify({ canaries: ["", "", ""] })],
    ["a common word in a token's place", JSON.stringify({ canaries: ["the", "SENTINEL-0123456789abcdef-BRAVO", "TRIPWIRE-0123456789abcdef-CHARLIE"] })],
    ["two tokens", JSON.stringify({ canaries: ["CANARY-0123456789abcdef-ALPHA", "SENTINEL-0123456789abcdef-BRAVO"] })],
    ["text that is not JSON", "not json"],
  ])("a stored file holding %s is replaced by a new well-formed set", async (_what, content) => {
    writeFileSync(storeFile(), content, "utf-8");
    const { engineFor, getSessionCanaries } = await freshProcess();
    engineFor("store-tampered");
    const adopted = getSessionCanaries("store-tampered");
    expect(adopted).toHaveLength(3);
    expect(adopted[0]).toMatch(/^CANARY-[0-9a-f]{16}-ALPHA$/);
    expect(adopted[1]).toMatch(/^SENTINEL-[0-9a-f]{16}-BRAVO$/);
    expect(adopted[2]).toMatch(/^TRIPWIRE-[0-9a-f]{16}-CHARLIE$/);
    expect((JSON.parse(readFileSync(storeFile(), "utf-8")) as { canaries: string[] }).canaries).toEqual(adopted);
  });

  it("a set that cannot be stored still guards the process that minted it", async () => {
    vi.resetModules();
    vi.doMock("../auth/secret-file.js", () => ({ writeSecretFileAtomic: () => { throw Object.assign(new Error("read-only"), { code: "EROFS" }); } }));
    try {
      const { engineFor, getSessionCanaries } = await freshProcessKeepingMocks();
      const engine = engineFor("store-unwritable");
      const tokens = getSessionCanaries("store-unwritable");
      expect(tokens).toHaveLength(3);
      expect(engine.checkOutput(`leaked ${tokens[2]}`)).not.toBeNull();
      expect(existsSync(storeFile())).toBe(false);
    } finally {
      vi.doUnmock("../auth/secret-file.js");
    }
  });

  it("the file is the app's own secret: enrolled at rest, and the agent's file tools neither read nor write it", () => {
    expect(isAppAtRestSecretBasename(CANARY_STORE_BASENAME)).toBe(true);
    const workspace = join(tmpdir(), "canary-store-ws");
    for (const mode of ["workspace", "common", "unrestricted"] as const) {
      for (const action of ["read", "write"] as const) {
        expect(evaluateFileAccess(workspace, mode, () => true, action, storeFile()).allowed, `${action} in ${mode}`).toBe(false);
      }
    }
  });
});

async function freshProcessKeepingMocks() {
  const engine = await import("./threat-engine.js");
  let seq = 0;
  const engineFor = (sessionId: string) => new engine.ThreatEngine(join(tmpdir(), `lax-canary-store-ro-${process.pid}-${seq++}`), sessionId);
  return { engineFor, getSessionCanaries: engine.getSessionCanaries };
}
