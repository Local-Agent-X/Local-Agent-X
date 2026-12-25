// Settings' Test says why a credential failed in the service's own words, and
// does not call a bad token a missing permission. Bodies are the answers each
// service gave a fake token (2026-12-16).
import { describe, expect, it, vi } from "vitest";

let answer = { status: 200, body: "{}" };
vi.mock("../tools/web-egress.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../tools/web-egress.js")>()),
  canonicalFetch: vi.fn(async () => new Response(answer.body, { status: answer.status })),
}));

import { checkConnection } from "./connection-check.js";
import { BUILTIN_INTEGRATIONS } from "./builtins/index.js";
import type { IntegrationConfig } from "./types.js";

const vault = { get: () => "fake", set: () => {}, destinationDecision: () => "ask" as const };
function config(id: string, extra: Partial<IntegrationConfig> = {}): IntegrationConfig {
  const d = BUILTIN_INTEGRATIONS.find((i) => i.id === id)!;
  return { ...d, secretName: d.credentials[0].name, ...extra } as IntegrationConfig;
}
async function reasonFor(id: string, status: number, body: unknown, extra?: Partial<IntegrationConfig>) {
  answer = { status, body: typeof body === "string" ? body : JSON.stringify(body) };
  return (await checkConnection(config(id, extra), vault)).reason;
}

describe("Test's reason for a failed credential", () => {
  it("a 403 that says the token is invalid is a rejection, not a missing permission", async () => {
    const reason = await reasonFor("vercel", 403, { error: { code: "forbidden", message: "Not authorized", invalidToken: true } });
    expect(reason).toMatch(/^Vercel rejected the credential/);
    expect(reason).toContain('Vercel said: "Not authorized"');
  });

  it("a 403 without that is still a permission", async () => {
    expect(await reasonFor("github", 403, { message: "Resource not accessible" })).toMatch(/accepted the credential but refused/);
  });

  it("a 400 carries the service's explanation", async () => {
    expect(await reasonFor("google", 400, { error: { code: 400, message: "API key not valid. Please pass a valid API key." } }))
      .toBe('YouTube Data API answered HTTP 400. YouTube Data API said: "API key not valid. Please pass a valid API key.".');
    expect(await reasonFor("resend", 400, { statusCode: 400, message: "API key is invalid", name: "validation_error" })).toContain('"API key is invalid"');
    expect(await reasonFor("cloudflare", 400, { success: false, errors: [{ code: 6003, message: "Invalid request headers" }] })).toContain('"Invalid request headers"');
  });

  it("a 404 at a site the user typed points at that address", async () => {
    const reason = await reasonFor("atlassian", 404, { errorMessage: "Site temporarily unavailable", errorCode: "OTHER" }, { siteValue: "nope" } as Partial<IntegrationConfig>);
    expect(reason).toContain("Check the site address you gave at setup.");
    expect(reason).toContain('"Site temporarily unavailable"');
  });

  it("a body that is not JSON, or says nothing, adds nothing", async () => {
    expect(await reasonFor("github", 401, "<html>nope</html>")).toBe("GitHub rejected the credential. Check you copied the right value (and the whole of it).");
  });

  it("a long explanation is cut", async () => {
    const reason = await reasonFor("github", 401, { message: "x".repeat(500) });
    expect(reason!.length).toBeLessThan(400);
    expect(reason).toContain("…");
  });
});
