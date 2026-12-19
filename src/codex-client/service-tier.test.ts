/**
 * The serving tier a caller asks for reaches the ChatGPT plan's request body as
 * `service_tier`, and only that endpoint's: another Responses API (xAI's) is
 * never sent it.
 */
import { describe, expect, it, vi } from "vitest";

const bodies: Array<Record<string, unknown>> = [];
vi.mock("./fetch-once.js", () => ({
  async fetchCodexOnce(input: { body: Record<string, unknown> }) { bodies.push(input.body); throw new Error("stop here"); },
}));

import { streamCodexResponse } from "./index.js";

async function bodyFor(extra: Record<string, unknown>): Promise<Record<string, unknown>> {
  bodies.length = 0;
  const params = { token: "t", model: "gpt-6.2-sol", messages: [{ role: "user", content: "hi" }], systemPrompt: "s", ...extra };
  await expect(streamCodexResponse(params as Parameters<typeof streamCodexResponse>[0]).next()).rejects.toThrow("stop here");
  return bodies[0];
}

describe("the ChatGPT plan's serving tier", () => {
  it("is sent when asked for", async () => {
    expect((await bodyFor({ serviceTier: "priority" })).service_tier).toBe("priority");
  });

  it("is not sent when not asked for", async () => {
    expect(await bodyFor({})).not.toHaveProperty("service_tier");
  });

  it("is never sent to another Responses API", async () => {
    const endpoint = { url: "https://api.x.ai/v1/responses", headers: {} };
    expect(await bodyFor({ serviceTier: "priority", endpoint })).not.toHaveProperty("service_tier");
  });
});
