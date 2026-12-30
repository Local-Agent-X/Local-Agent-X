import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { CryptoAuditTrail } from "../threat/audit-trail.js";
import { listAuditFiles, parseAuditLines } from "../threat/audit-crypto.js";
import { importContainerAudit } from "./container-audit-import.js";

let host: string;
let state: string;
const before = { dir: process.env.LAX_DATA_DIR, key: process.env.LAX_AUDIT_KEY };

beforeEach(() => {
  host = mkdtempSync(join(tmpdir(), "lax-audit-host-"));
  state = mkdtempSync(join(tmpdir(), "lax-audit-container-"));
  process.env.LAX_DATA_DIR = host;
  process.env.LAX_AUDIT_KEY = "container-import-test-key-0123456789";
});
afterEach(() => {
  if (before.dir === undefined) delete process.env.LAX_DATA_DIR; else process.env.LAX_DATA_DIR = before.dir;
  if (before.key === undefined) delete process.env.LAX_AUDIT_KEY; else process.env.LAX_AUDIT_KEY = before.key;
  for (const dir of [host, state]) rmSync(dir, { recursive: true, force: true });
});

const hostFile = (): string => listAuditFiles(join(host, "audit"))[0].path;
const reasons = (): string[] => parseAuditLines(readFileSync(hostFile(), "utf-8")).map((e) => e.reason);

function containerRan(...said: string[]): void {
  const trail = new CryptoAuditTrail(state);
  for (const reason of said) trail.record({ sessionId: "agent-9", event: "tool_executed", toolName: "bash", decision: "allow", reason });
}

describe("importContainerAudit", () => {
  it("puts the container's records on this machine's chain, once", () => {
    containerRan("ran one", "ran two");
    importContainerAudit(state, "op_1");
    importContainerAudit(state, "op_1");
    expect(reasons()).toEqual([expect.stringMatching(/^\[container \S+\] ran one$/), expect.stringMatching(/ran two$/)]);
    expect(CryptoAuditTrail.verify(hostFile())).toMatchObject({ valid: true, total: 2 });
    expect(existsSync(join(state, "audit"))).toBe(false);
  });

  it("says so when they were changed", () => {
    containerRan("ran one", "ran two");
    const [{ path }] = listAuditFiles(join(state, "audit"));
    writeFileSync(path, readFileSync(path, "utf-8").replace("ran one", "ran 0ne"));
    importContainerAudit(state, "op_1");
    expect(reasons()[0]).toContain("do not verify");
    expect(reasons()[1]).toContain("unverified");
  });

  it("a container that recorded nothing leaves nothing", () => {
    importContainerAudit(state, "op_1");
    expect(listAuditFiles(join(host, "audit"))).toEqual([]);
  });
});
