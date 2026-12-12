/**
 * A delegated worker rebuilds its tools in a child process and refuses any
 * whose fingerprint differs from the one the server recorded. The bundled
 * server prints a tool's function differently from the unbundled file the
 * child loads, so a fingerprint of that text refused every worker
 * (2026-12-03 to 12-12). Under a build, the build id names the code.
 */
import { afterEach, describe, expect, it, vi } from "vitest";
import type { ToolDefinition } from "../../types.js";

const build = vi.hoisted(() => ({ id: null as string | null }));
vi.mock("../worker-code-freshness.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../worker-code-freshness.js")>()),
  runningBuildId: () => build.id,
}));

const { toolFingerprint } = await import("./runtime-surface.js");
const { unifiedRegistry } = await import("../../tools/registry.js");

const NAME = "fingerprint_probe_tool";

// The same tool as the server's bundle and the worker's unbundled file print it.
const asBundled = (): ToolDefinition => ({
  name: NAME,
  description: "probe",
  parameters: { type: "object", properties: {} },
  async execute(args2) { return { content: String(args2.x) }; },
});
const asUnbundled = (): ToolDefinition => ({
  name: NAME,
  description: "probe",
  parameters: { type: "object", properties: {} },
  async execute(args) {
    // the comment the bundle drops
    return { content: String(args.x) };
  },
});

/** The fingerprint a process computes for its own registered copy of the tool. */
function fingerprintIn(tool: ToolDefinition, buildId: string | null, sourceFingerprint?: string): string {
  build.id = buildId;
  unifiedRegistry.register(tool, sourceFingerprint ? { sourceFingerprint } : undefined);
  return toolFingerprint(tool);
}

afterEach(() => { unifiedRegistry.unregister(NAME); build.id = null; });

describe("toolFingerprint across the bundled server and an unbundled worker", () => {
  it("matches for the same build, though the function's text differs", () => {
    expect(fingerprintIn(asBundled(), "build-a")).toBe(fingerprintIn(asUnbundled(), "build-a"));
  });

  it("differs when the build differs", () => {
    expect(fingerprintIn(asBundled(), "build-a")).not.toBe(fingerprintIn(asBundled(), "build-b"));
  });

  it("differs when the contract or the provenance differs", () => {
    const base = fingerprintIn(asBundled(), "build-a");
    expect(fingerprintIn({ ...asBundled(), description: "changed" }, "build-a")).not.toBe(base);
    expect(fingerprintIn(asBundled(), "build-a", "plugin-x")).not.toBe(fingerprintIn(asBundled(), "build-a", "plugin-y"));
  });

  it("compares the function's text when running from source, as before", () => {
    expect(fingerprintIn(asBundled(), null)).not.toBe(fingerprintIn(asUnbundled(), null));
    expect(fingerprintIn(asBundled(), null)).toBe(fingerprintIn(asBundled(), null));
  });
});
