// The agent is told an endpoint's method, path and description, not its
// params. A read whose service refuses it without a query parameter has to
// name that parameter in its description, or the call as told is incomplete.
import { describe, it, expect } from "vitest";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import * as sendTools from "./send-tools.js";
import { IntegrationRegistry } from "../registry.js";
import type { IntegrationDeclaration, IntegrationEndpoint } from "../types.js";

const connectors: IntegrationDeclaration[] = Object.values(sendTools);

/** The line the agent reads for one endpoint, with only its integration connected. */
function toldToAgent(id: string, endpoint: IntegrationEndpoint): string {
  const dir = mkdtempSync(join(tmpdir(), "lax-send-tools-"));
  try {
    const registry = new IntegrationRegistry(dir, { has: () => true });
    if (id === "twilio") registry.setSiteValue(id, `AC${"0".repeat(32)}`);
    registry.markInstalled(id, true);
    const line = registry.getAgentContext().split("\n").find((l) => l.startsWith(`- ${endpoint.method} ${endpoint.path} `));
    expect(line, `${id} ${endpoint.name} is told to the agent`).toBeDefined();
    return line!;
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

const reads = connectors.flatMap((d) =>
  d.endpoints.filter((e) => e.method === "GET").map((e) => [`${d.id} ${e.name}`, d.id, e] as const));

describe("every read of a service that sends for you", () => {
  it("covers all four connectors", () => {
    expect([...new Set(reads.map(([, id]) => id))].sort()).toEqual(["postmark", "resend", "sendgrid", "twilio"]);
  });

  it.each(reads)("%s tells the agent each query parameter it requires", (_name, id, endpoint) => {
    const line = toldToAgent(id, endpoint);
    const required = Object.entries(endpoint.params ?? {})
      .filter(([name, param]) => param.required && !endpoint.path.includes(`{${name}}`))
      .map(([name]) => name);
    expect(required.filter((name) => !new RegExp(`\\b${name}=`).test(line))).toEqual([]);
  });
});

describe("Postmark's List Sent example", () => {
  it("is a query Postmark accepts: count up to 500, and an offset", () => {
    const listSent = sendTools.postmarkIntegration.endpoints.find((e) => e.name === "List Sent")!;
    const query = new URLSearchParams(toldToAgent("postmark", listSent).match(/\?(\w+=[\w&=]*)/)?.[1] ?? "");
    expect([...query.keys()]).toEqual(["count", "offset"]);
    expect(Number(query.get("count"))).toBeGreaterThan(0);
    expect(Number(query.get("count"))).toBeLessThanOrEqual(500);
    expect(query.get("offset")).toBe("0");
  });
});
