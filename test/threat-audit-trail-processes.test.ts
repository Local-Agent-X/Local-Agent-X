// The daily file has more than one writer: an execution worker runs a
// background agent's tools in a process of its own. Separate instances stand in
// for processes here (each holds its own chain head, as a process does); the
// last test uses real ones.
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { spawn } from "node:child_process";
import { appendFileSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { CryptoAuditTrail } from "../src/threat/audit-trail.js";
import { anchorPathFor, currentAuditDate } from "../src/threat/audit-crypto.js";
import { _resetAuditKeyCacheForTests } from "../src/app-runtime/audit-signing.js";

let dir: string;
const before = { dir: process.env.LAX_DATA_DIR, key: process.env.LAX_AUDIT_KEY };

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "lax-audit-procs-"));
  process.env.LAX_DATA_DIR = dir;
  process.env.LAX_AUDIT_KEY = "test-fixed-audit-seed";
  _resetAuditKeyCacheForTests();
});
afterEach(() => {
  if (before.dir === undefined) delete process.env.LAX_DATA_DIR; else process.env.LAX_DATA_DIR = before.dir;
  if (before.key === undefined) delete process.env.LAX_AUDIT_KEY; else process.env.LAX_AUDIT_KEY = before.key;
  _resetAuditKeyCacheForTests();
  rmSync(dir, { recursive: true, force: true });
});

const file = (): string => join(dir, "audit", `${currentAuditDate()}.jsonl`);
const add = (trail: CryptoAuditTrail, reason: string) => trail.record({ sessionId: "s", event: "tool_executed", decision: "allow", reason });

describe("several writers, one chain", () => {
  it("interleaved writers continue each other's chain, anchors included", () => {
    const server = new CryptoAuditTrail(dir);
    const worker = new CryptoAuditTrail(dir);
    for (let i = 0; i < 5; i++) { add(server, `server ${i}`); add(worker, `worker ${i}`); add(worker, `worker again ${i}`); }
    expect(CryptoAuditTrail.verify(file())).toEqual({ valid: true, total: 15, anchorChecked: true });
  });

  it("a file cut short under a running writer is still a break, not a new start", () => {
    const trail = new CryptoAuditTrail(dir);
    for (let i = 0; i < 4; i++) add(trail, `r${i}`);
    for (const path of [file(), anchorPathFor(file())]) {
      writeFileSync(path, readFileSync(path, "utf-8").split("\n").slice(0, 2).join("\n") + "\n");
    }
    add(trail, "after the cut");
    expect(CryptoAuditTrail.verify(file()).valid).toBe(false);
  });

  it("rows added without the key are not taken over", () => {
    const trail = new CryptoAuditTrail(dir);
    const last = add(trail, "real");
    appendFileSync(file(), JSON.stringify({ ...last, seq: 1, prevHash: last.hash, reason: "forged", hash: "0".repeat(64) }) + "\n");
    expect(add(trail, "next").prevHash).toBe(last.hash);
    expect(CryptoAuditTrail.verify(file()).valid).toBe(false);
  });

  it("two processes appending at once leave one valid chain with every row", async () => {
    const script = join(dir, "writer.mts");
    const trailUrl = pathToFileURL(join(process.cwd(), "src/threat/audit-trail.ts")).href;
    writeFileSync(script, `import { CryptoAuditTrail } from ${JSON.stringify(trailUrl)};
const t = new CryptoAuditTrail(process.env.LAX_DATA_DIR);
for (let i = 0; i < 40; i++) t.record({ sessionId: process.argv[2], event: "tool_executed", decision: "allow", reason: "r" + i });
process.exit(0);
`);
    const run = (name: string): Promise<{ code: number | null; err: string }> => new Promise((done) => {
      const child = spawn(process.execPath, ["--import", "tsx", script, name], { cwd: process.cwd(), env: { ...process.env }, stdio: ["ignore", "ignore", "pipe"] });
      let err = "";
      child.stderr.on("data", (d: Buffer) => { err += d.toString(); });
      child.on("close", (code) => done({ code, err }));
    });
    const ended = await Promise.all([run("a"), run("b"), run("c")]);
    expect(ended.map((e) => e.code), ended.map((e) => e.err).join("\n")).toEqual([0, 0, 0]);
    expect(CryptoAuditTrail.verify(file())).toEqual({ valid: true, total: 120, anchorChecked: true });
  }, 60_000);
});
