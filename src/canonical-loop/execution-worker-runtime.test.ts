import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { SecurityLayer } from "../security/layer/index.js";
import { adoptServerIdentity } from "./execution-worker-runtime.js";

const workspace = mkdtempSync(join(tmpdir(), "lax-worker-identity-"));
const priorPort = SecurityLayer._selfPort;
afterAll(() => {
  SecurityLayer._selfPort = priorPort;
  rmSync(workspace, { recursive: true, force: true });
});

const policyOn = (port: string) => {
  SecurityLayer._selfPort = port;
  return new SecurityLayer(workspace, "workspace").runtimePolicyFingerprint();
};

describe("adoptServerIdentity", () => {
  it("gives the worker its server's port, so the sealed policy it rebuilds matches the server's", () => {
    // The server on 60364 seals the policy a worker must reproduce.
    const sealedByServer = policyOn("60364");
    // A fresh worker process starts at the default port.
    SecurityLayer._selfPort = "7007";
    expect(new SecurityLayer(workspace, "workspace").runtimePolicyFingerprint()).not.toBe(sealedByServer);
    adoptServerIdentity({ port: 60364 });
    expect(SecurityLayer._selfPort).toBe("60364");
    expect(new SecurityLayer(workspace, "workspace").runtimePolicyFingerprint()).toBe(sealedByServer);
  });

  it("falls back to the default port when the config names none, as the server does", () => {
    SecurityLayer._selfPort = "1234";
    adoptServerIdentity({});
    expect(SecurityLayer._selfPort).toBe("7007");
  });
});
