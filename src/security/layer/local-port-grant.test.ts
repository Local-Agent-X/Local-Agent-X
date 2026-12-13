// The user's way out of a refused port on this machine: the refusal names the
// port as an "allow-local-port" action, the user allows it (the block's notice,
// or the in-app browser's error card), and the port joins localServicePorts,
// which every egress reader then admits. A reserved port or this server's own
// is never offered and never granted. Read against real on-disk config.
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { _setInterfaceAddressesForTests, allowLocalPortAction, allowLocalServicePort, selfPort, setSelfPort, shellLoopbackReachable } from "./loopback-grant.js";
import { evaluateEgressForUrl } from "./network-policy.js";
import { SecurityLayer } from "./layer-core.js";

let dir: string;
let prev: string | undefined;
let prevSelf: string;
beforeEach(() => {
  prev = process.env.LAX_DATA_DIR;
  dir = mkdtempSync(join(tmpdir(), "lax-local-port-grant-"));
  process.env.LAX_DATA_DIR = dir;
  prevSelf = selfPort();
  setSelfPort("7031");
  _setInterfaceAddressesForTests(() => ["127.0.0.1", "192.168.1.127"]);
});
afterEach(() => {
  if (prev === undefined) delete process.env.LAX_DATA_DIR; else process.env.LAX_DATA_DIR = prev;
  rmSync(dir, { recursive: true, force: true });
  setSelfPort(prevSelf);
  _setInterfaceAddressesForTests(null);
});

const refusal = (url: string) => evaluateEgressForUrl(url, selfPort());
const saved = () => JSON.parse(readFileSync(join(dir, "security.json"), "utf-8")) as Record<string, unknown>;

describe("a refused port on this machine offers the user a way out", () => {
  it.each([
    ["http://localhost:3210/", "localhost"],
    ["http://127.0.0.1:3210/", "127.0.0.1"],
    ["http://[::1]:3210/", "::1"],
    ["http://192.168.1.127:3210/", "192.168.1.127"],
  ])("%s is refused with allow-local-port for 3210", (url, host) => {
    const d = refusal(url);
    expect(d.allowed).toBe(false);
    expect(d.action).toEqual({ kind: "allow-local-port", host, port: "3210" });
  });

  it("a device elsewhere on the network keeps its own allow-host way out", () => {
    expect(refusal("http://192.168.1.50:8080/").action).toEqual({ kind: "allow-host", host: "192.168.1.50" });
  });

  it("no port spelled, this server's own port and a reserved port offer nothing", () => {
    expect(allowLocalPortAction("127.0.0.1", "")).toBeUndefined();
    expect(allowLocalPortAction("127.0.0.1", "7031")).toBeUndefined();
    expect(allowLocalPortAction("example.com", "3210")).toBeUndefined();
    expect(refusal("http://127.0.0.1/").action).toBeUndefined();
  });
});

describe("allowing the port", () => {
  it("joins localServicePorts, keeps every other key, and every reader admits it", () => {
    writeFileSync(join(dir, "security.json"), JSON.stringify({ fileAccessMode: "common", localServicePorts: [8080] }));
    expect(refusal("http://192.168.1.127:3210/").allowed).toBe(false);
    expect(allowLocalServicePort("3210")).toEqual(["3210", "8080"]);
    expect(saved()).toEqual({ fileAccessMode: "common", localServicePorts: [3210, 8080] });
    expect(refusal("http://localhost:3210/").allowed).toBe(true);
    expect(refusal("http://192.168.1.127:3210/").allowed).toBe(true);
    expect(shellLoopbackReachable("3210")).toBe(true);
  });

  it("is idempotent", () => {
    allowLocalServicePort(3210);
    expect(allowLocalServicePort("3210")).toEqual(["3210"]);
  });

  it("refuses a non-port, this server's own port, and writes nothing", () => {
    expect(() => allowLocalServicePort("abc")).toThrow(/not a port/);
    expect(() => allowLocalServicePort("70000")).toThrow(/not a port/);
    expect(() => allowLocalServicePort("7031")).toThrow(/Local Agent X's own/);
    expect(() => readFileSync(join(dir, "security.json"))).toThrow();
  });

  it("reaches a SecurityLayer built before the grant (its tool-call gate)", () => {
    const layer = new SecurityLayer(dir);
    const call = () => layer.evaluate({ toolName: "http_request", args: { url: "http://127.0.0.1:3210/" }, sessionId: "t" });
    const before = call();
    expect(before.allowed).toBe(false);
    allowLocalServicePort("3210");
    expect(call().allowed).toBe(true);
  });
});
