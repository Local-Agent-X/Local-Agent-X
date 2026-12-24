import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { SecurityLayer } from "./layer-core.js";
import { restoreSecurityAllowedPaths, snapshotSecurityRuntime, type SecurityRuntimeIdentity } from "./runtime-state.js";

let dataDir: string;
let previousDataDir: string | undefined;

beforeEach(() => {
  previousDataDir = process.env.LAX_DATA_DIR;
  dataDir = mkdtempSync(join(tmpdir(), "security-runtime-state-"));
  process.env.LAX_DATA_DIR = dataDir;
});

afterEach(() => {
  if (previousDataDir === undefined) delete process.env.LAX_DATA_DIR;
  else process.env.LAX_DATA_DIR = previousDataDir;
  rmSync(dataDir, { recursive: true, force: true });
});

describe("SecurityLayer recovered runtime identity", () => {
  it("captures global and same-session paths without leaking another session", () => {
    const globalPath = resolve(dataDir, "global");
    const ownPath = resolve(dataDir, "own");
    const otherPath = resolve(dataDir, "other");
    const paths = new Map<string, Set<string>>([
      ["_global", new Set([globalPath])],
      ["session-own", new Set([ownPath])],
      ["session-other", new Set([otherPath])],
    ]);

    const identity = snapshotSecurityRuntime(dataDir, "common", "refuse", paths, "session-own");
    expect(identity.allowedPaths).toEqual([
      { sessionId: "_global", path: globalPath },
      { sessionId: "session-own", path: ownPath },
    ]);
    expect(JSON.stringify(identity)).not.toContain(otherPath);
  });

  it("fingerprints effective policy semantics rather than JSON formatting", () => {
    const semantic = {
      fileAccessMode: "common",
      inlineEvalPolicy: "allow",
      egressMode: "permissive",
      localServicePorts: [7001, 7002],
    };
    writeFileSync(join(dataDir, "security.json"), JSON.stringify(semantic, null, 4));
    const formatted = new SecurityLayer(dataDir, "common").runtimePolicyFingerprint();
    writeFileSync(join(dataDir, "security.json"), JSON.stringify({
      localServicePorts: [7001, 7002],
      egressMode: "permissive",
      inlineEvalPolicy: "allow",
      fileAccessMode: "common",
    }));
    const compact = new SecurityLayer(dataDir, "common").runtimePolicyFingerprint();
    expect(compact).toBe(formatted);
  });

  it("rejects relative or oversized restored authority", () => {
    const add = () => {};
    expect(() => restoreSecurityAllowedPaths(
      [{ sessionId: "session", path: "relative/path" }], () => {}, add,
    )).toThrow("invalid persisted allowed path");
    expect(() => restoreSecurityAllowedPaths(
      Array.from({ length: 1_001 }, (_, i) => ({ sessionId: "session", path: resolve(dataDir, String(i)) })),
      () => {}, add,
    )).toThrow("invalid persisted allowed paths");
  });
});

describe("SecurityLayer granted folders across a restart", () => {
  const WORKER = "agent-run-resumed";
  const OTHER = "agent-run-other";
  const OUTSIDE = "outside workspace directory";

  let projectFolder: string;
  let sharedFolder: string;
  beforeEach(() => {
    projectFolder = join(dataDir, "projects", "app");
    sharedFolder = join(dataDir, "projects", "shared");
    for (const folder of [projectFolder, sharedFolder]) mkdirSync(folder, { recursive: true });
  });

  /** A layer as a new process builds it: the same settings, no folder granted. */
  const startedLayer = () => new SecurityLayer(join(dataDir, "install", "workspace"), "common");

  /** What a worker's surface stores for its session, read back from its JSON. */
  const persisted = (layer: SecurityLayer): SecurityRuntimeIdentity =>
    JSON.parse(JSON.stringify(layer.runtimeIdentity(WORKER)));

  const writeInto = (layer: SecurityLayer, folder: string, sessionId: string) => layer.evaluate({
    toolName: "write",
    args: { path: join(folder, "notes.md"), content: "x\n" },
    sessionId,
    callContext: "delegated",
  });

  it("gives a resumed worker its project folder back, and gives it to no other session", () => {
    const before = startedLayer();
    before.addAllowedPath(projectFolder, WORKER);

    const resumed = startedLayer();
    expect(writeInto(resumed, projectFolder, WORKER).reason).toContain(OUTSIDE);
    resumed.restoreAllowedPaths(persisted(before).allowedPaths);

    expect(writeInto(resumed, projectFolder, WORKER)).toMatchObject({ allowed: true });
    const other = writeInto(resumed, projectFolder, OTHER);
    expect(other.allowed).toBe(false);
    expect(other.reason).toContain(OUTSIDE);
  });

  it("gives a globally granted folder back to every session", () => {
    const before = startedLayer();
    before.addAllowedPath(sharedFolder);

    const resumed = startedLayer();
    resumed.restoreAllowedPaths(persisted(before).allowedPaths);

    expect(writeInto(resumed, sharedFolder, WORKER)).toMatchObject({ allowed: true });
    expect(writeInto(resumed, sharedFolder, OTHER)).toMatchObject({ allowed: true });
  });

  it("drops a folder held before the restore that the persisted grants do not name", () => {
    const before = startedLayer();
    before.addAllowedPath(projectFolder, WORKER);

    const resumed = startedLayer();
    resumed.addAllowedPath(sharedFolder, WORKER);
    expect(writeInto(resumed, sharedFolder, WORKER)).toMatchObject({ allowed: true });
    resumed.restoreAllowedPaths(persisted(before).allowedPaths);

    const dropped = writeInto(resumed, sharedFolder, WORKER);
    expect(dropped.allowed).toBe(false);
    expect(dropped.reason).toContain(OUTSIDE);
  });
});

describe("SecurityLayer policy fingerprint covers every setting", () => {
  interface StoredPolicy {
    fileAccessMode: string;
    inlineEvalPolicy: string;
    egressMode: string;
    localServicePorts: number[];
    /** null: no allowlist file, which is not the same policy as an empty list. */
    allowlist: string[] | null;
    selfPort: string;
  }

  // The allowlist is configured but empty: adding a host changes only the list,
  // and removing the file changes only whether one is configured.
  const BASE: StoredPolicy = {
    fileAccessMode: "common",
    inlineEvalPolicy: "refuse",
    egressMode: "strict",
    localServicePorts: [7001, 7002],
    allowlist: [],
    selfPort: "7007",
  };

  let previousSelfPort: string;
  beforeEach(() => { previousSelfPort = SecurityLayer._selfPort; });
  afterEach(() => { SecurityLayer._selfPort = previousSelfPort; });

  /** Store the policy where the product reads it, and fingerprint what a new layer loads. */
  function fingerprintOf({ allowlist, selfPort, ...security }: StoredPolicy): string {
    const allowlistPath = join(dataDir, "egress-allowlist.json");
    writeFileSync(join(dataDir, "security.json"), JSON.stringify(security));
    if (allowlist === null) rmSync(allowlistPath, { force: true });
    else writeFileSync(allowlistPath, JSON.stringify(allowlist));
    SecurityLayer._selfPort = selfPort;
    return new SecurityLayer(dataDir).runtimePolicyFingerprint();
  }

  const changes: Array<[setting: string, change: Partial<StoredPolicy>]> = [
    ["file access mode", { fileAccessMode: "workspace" }],
    ["inline eval policy", { inlineEvalPolicy: "allow" }],
    ["egress mode", { egressMode: "permissive" }],
    ["whether an egress allowlist is configured", { allowlist: null }],
    ["an added egress allowlist host", { allowlist: ["example.com"] }],
    ["an added local service port", { localServicePorts: [7001, 7002, 7003] }],
    ["the server's own port", { selfPort: "7008" }],
  ];

  it.each(changes)("differs when only this changes: %s", (_setting, change) => {
    expect(fingerprintOf({ ...BASE, ...change })).not.toBe(fingerprintOf(BASE));
  });

  it("is the same for the same hosts and ports in another order", () => {
    const listed = fingerprintOf({ ...BASE, allowlist: ["a.example.com", "b.example.com"] });
    expect(fingerprintOf({ ...BASE, allowlist: ["b.example.com", "a.example.com"] })).toBe(listed);
    expect(fingerprintOf({ ...BASE, localServicePorts: [7002, 7001] })).toBe(fingerprintOf(BASE));
  });
});
