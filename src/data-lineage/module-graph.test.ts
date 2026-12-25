// The credential-file reads need the shell reader the delete proofs and the
// worktree fence use. It lived in tool-execution/, which imports data-lineage/:
// a cycle that decides at boot which module's constants exist yet, and one like
// it crashed the server at start with the build and every test green
// (2026-12-11). The reader is in security/layer/, which both may import.
import { readdirSync, readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

const HERE = fileURLToPath(new URL(".", import.meta.url));

/** The modules src/index.ts imports before it starts the server, in order. */
const BOOT = ["./sandbox/server-confine.js", "./config.js", "./qualification-boot.js", "./server/index.js", "./auth/index.js", "./startup-integrity.js", "./lifecycle.js"];

describe("data-lineage in the module graph", () => {
  it("the order below is the one src/index.ts loads", () => {
    const index = readFileSync(new URL("../index.ts", import.meta.url), "utf-8");
    const loaded = [...index.matchAll(/^const \{[^}]*\} = await import\("([^"]+)"\)/gm)].map((m) => m[1]);
    expect([...new Set(loaded)].slice(0, BOOT.length)).toEqual(BOOT);
  });

  it("imports nothing of tool-execution, which imports it", () => {
    const back = readdirSync(HERE).filter((f) => f.endsWith(".ts") && !f.endsWith(".test.ts"))
      .filter((f) => /from\s+"[^"]*tool-execution\//.test(readFileSync(new URL(f, import.meta.url), "utf-8")));
    expect(back).toEqual([]);
  });

  it("the server's modules load in the order boot loads them", async () => {
    // src/index.ts, up to where it starts the server.
    await import("../sandbox/server-confine.js");
    await import("../config.js");
    await import("../qualification-boot.js");
    const { startServer } = await import("../server/index.js");
    const { loadTokens } = await import("../auth/index.js");
    await import("../startup-integrity.js");
    await import("../lifecycle.js");
    expect([typeof startServer, typeof loadTokens]).toEqual(["function", "function"]);
  }, 60_000);
});
