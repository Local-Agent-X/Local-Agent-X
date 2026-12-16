// Settings → Secrets → a secret → Login page: PATCH changes the metadata only,
// the value is never re-sent. A login page ties a website password to its
// site, so it must be a web address, and open tabs hear about the change.
import { describe, expect, it, vi } from "vitest";
import { Readable } from "node:stream";

vi.mock("../../integrations/registry.js", () => ({ activeIntegrationRegistry: () => undefined }));
vi.mock("../../tools/email-config.js", () => ({ emailPasswordSecretNames: () => [] }));
vi.mock("../../agents/personal-helpers.js", () => ({ helperUsingSecret: () => undefined }));

const { handleSecretsRoutes } = await import("./secrets.js");

async function patch(name: string, body: Record<string, unknown>) {
  const req = Readable.from([Buffer.from(JSON.stringify(body))]) as Readable & { headers: Record<string, string> };
  req.headers = {};
  const res = { statusCode: 0, body: "", setHeader() {}, writeHead(s: number) { res.statusCode = s; return res; }, end(c?: string) { if (c) res.body = c; return res; } };
  const secretsStore = { get: (n: string) => (n === "DISCORD_PASSWORD" ? "hunter2" : undefined), set: vi.fn() };
  const broadcastAll = vi.fn();
  await handleSecretsRoutes("PATCH", new URL(`http://127.0.0.1/api/secrets/${name}`), req as never, res as never, { secretsStore, broadcastAll } as never, "operator");
  return { status: res.statusCode, body: JSON.parse(res.body || "{}"), set: secretsStore.set.mock.calls, broadcastAll };
}

describe("PATCH /api/secrets/<name> — the login page", () => {
  it("saves it with the stored value untouched, and tells the open tabs", async () => {
    const out = await patch("DISCORD_PASSWORD", { url: "  https://discord.com/login " });
    expect(out.status).toBe(200);
    expect(out.set).toEqual([["DISCORD_PASSWORD", "hunter2", { service: undefined, account: undefined, url: "https://discord.com/login", notes: undefined }]]);
    expect(out.broadcastAll).toHaveBeenCalledWith({ type: "settings_changed", settings: { secrets: true } });
  });

  it("refuses an address that names no website, and saves nothing", async () => {
    for (const url of ["discord", "", "javascript:alert(1)", "file:///C:/x"]) {
      const out = await patch("DISCORD_PASSWORD", { url });
      expect(out.status, url).toBe(400);
      expect(out.set, url).toEqual([]);
      expect(out.broadcastAll, url).not.toHaveBeenCalled();
    }
  });

  it("leaves the site alone when only other details change", async () => {
    const out = await patch("DISCORD_PASSWORD", { notes: "main account" });
    expect(out.status).toBe(200);
    expect(out.set[0][2]).toMatchObject({ url: undefined, notes: "main account" });
  });
});
