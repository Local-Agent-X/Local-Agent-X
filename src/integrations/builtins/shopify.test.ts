// The scope Shopify's setup steps ask for, read_orders, covers only orders
// created in the last 60 days. The agent and the user both have to be told, or
// "last year's sales" is answered from two months of orders.
import { describe, it, expect } from "vitest";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { IntegrationRegistry } from "../registry.js";
import { shopifyIntegration } from "./commerce.js";

const LIMIT = /only orders created in the last 60 days/;

/** The line about Shopify's one endpoint in the prompt block the agent reads. */
function endpointLineToldToAgent(): string | undefined {
  const dir = mkdtempSync(join(tmpdir(), "lax-shopify-"));
  try {
    const registry = new IntegrationRegistry(dir, { has: () => true });
    expect(registry.setSiteValue("shopify", "yourstore")).toBeNull();
    registry.markInstalled("shopify", true);
    return registry.getAgentContext().split("\n").find((l) => l.startsWith("- POST /graphql.json "));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

describe("Shopify's 60-day order limit", () => {
  it("is told to the agent, with not to pass those orders off as all of them", () => {
    const line = endpointLineToldToAgent();
    expect(line).toMatch(LIMIT);
    expect(line).toMatch(/never present them as all orders/);
  });

  it("is told to the user in the setup text", () => {
    expect(shopifyIntegration.authInstructions).toMatch(LIMIT);
  });

  it("leaves the steps asking for read_orders and not read_all_orders", () => {
    const steps = shopifyIntegration.authInstructions.split("\n").filter((l) => /^\d+\. /.test(l));
    expect(steps.find((s) => s.includes("Admin API scopes"))).toMatch(/\bread_orders\b/);
    expect(steps.join("\n")).not.toContain("read_all_orders");
  });
});
