// Renaming a secret from Settings: the store keeps its value and approvals;
// a name something reads by that name (an installed integration's key, the
// email password) keeps its name, or that service would quietly disconnect.
import { describe, expect, it, vi } from "vitest";
import { Readable } from "node:stream";

const registry = vi.hoisted(() => ({ list: () => [{ name: "GitHub", installed: true, credentials: [{ name: "GITHUB_TOKEN" }] }] }));
vi.mock("../../integrations/registry.js", () => ({ activeIntegrationRegistry: () => registry }));
vi.mock("../../tools/email-config.js", () => ({ emailPasswordSecretNames: () => ["SMTP_PASS", "FASTMAIL"] }));
vi.mock("../../agents/personal-helpers.js", () => ({ helperUsingSecret: (name: string) => (name === "GOOGLE_CAL" ? `Mya's helper "calendar" uses` : undefined) }));

const { handleSecretsRoutes } = await import("./secrets.js");

async function rename(from: string, to: string) {
  const req = Readable.from([Buffer.from(JSON.stringify({ to }))]) as Readable & { headers: Record<string, string> };
  req.headers = {};
  const res = { statusCode: 0, body: "", setHeader() {}, writeHead(s: number) { res.statusCode = s; return res; }, end(c?: string) { if (c) res.body = c; return res; } };
  const names = new Set(["GOOGLE_KEY_V2", "GITHUB_TOKEN", "FASTMAIL", "GOOGLE_CAL", "TAKEN"]);
  const secretsStore = {
    has: (name: string) => names.has(name),
    rename: vi.fn((a: string, b: string) => { if (names.has(b)) throw new Error(`A secret named ${b} already exists`); names.delete(a); names.add(b); }),
  };
  const broadcastAll = vi.fn();
  await handleSecretsRoutes("POST", new URL(`http://127.0.0.1/api/secrets/${from}/rename`), req as never, res as never, { secretsStore, broadcastAll } as never, "operator");
  return { status: res.statusCode, body: JSON.parse(res.body || "{}"), renamed: secretsStore.rename.mock.calls, broadcastAll };
}

describe("POST /api/secrets/<name>/rename", () => {
  it("renames, normalising the new name, and tells the open tabs", async () => {
    const out = await rename("GOOGLE_KEY_V2", "google key");
    expect(out.status).toBe(200);
    expect(out.renamed).toEqual([["GOOGLE_KEY_V2", "GOOGLE_KEY"]]);
    expect(out.broadcastAll).toHaveBeenCalledWith({ type: "settings_changed", settings: { secrets: true, plugins: true } });
  });

  it("keeps the name of an installed integration's key, the email password, and a key a helper script uses", async () => {
    for (const name of ["GITHUB_TOKEN", "FASTMAIL", "GOOGLE_CAL"]) {
      const out = await rename(name, "OTHER");
      expect(out.status).toBe(409);
      expect(out.renamed).toEqual([]);
    }
  });

  it("refuses a name that is taken", async () => {
    const out = await rename("GOOGLE_KEY_V2", "TAKEN");
    expect(out.status).toBe(409);
    expect(out.body.error).toMatch(/already exists/);
  });
});
