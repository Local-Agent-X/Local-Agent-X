// @vitest-environment happy-dom
//
// Settings → Secrets → a secret → Login page (public/js/secrets.js): it shows
// which site a website password fills on, or that it has none, and saves a
// login page with PATCH, the metadata only: the value is never sent again.
//
// A classic global script, so its source runs in a Function factory with the
// globals it reaches for passed in, and hands back the handlers under test.
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { beforeEach, describe, expect, it, vi } from "vitest";

const here = dirname(fileURLToPath(import.meta.url));
const source = readFileSync(join(here, "../public/js/secrets.js"), "utf8");
const page = readFileSync(join(here, "../public/app.html"), "utf8");
const detailView = page.slice(page.indexOf('<div id="secret-detail-view"'), page.indexOf('<div id="secret-create-modal-overlay"'));
const esc = (v: unknown) => String(v ?? "").replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;").replace(/'/g, "&#39;");

type Handlers = { loadSecrets: () => Promise<void>; selectSecretItem: (name: string) => void; saveSecretUrl: () => Promise<void> };

let vault: Array<Record<string, unknown>>;
let apiFetch: ReturnType<typeof vi.fn>;
let patchAnswer: { ok: boolean; body: Record<string, unknown> };

function load(): Handlers {
  const apiJson = vi.fn(async () => vault);
  apiFetch = vi.fn(async (_path: string, opts: { body: string }) => {
    if (patchAnswer.ok) vault = vault.map((s) => ({ ...s, ...JSON.parse(opts.body), origin: new URL(JSON.parse(opts.body).url).origin }));
    return { ok: patchAnswer.ok, json: async () => patchAnswer.body };
  });
  return new Function("apiJson", "apiFetch", "apiPost", "esc", "alert", "confirm",
    `${source}\nreturn { loadSecrets, selectSecretItem, saveSecretUrl };`)(apiJson, apiFetch, vi.fn(), esc, vi.fn(), () => true) as Handlers;
}

const text = (id: string) => document.getElementById(id)!.textContent;
const input = () => document.getElementById("secret-url-input") as HTMLInputElement;

beforeEach(() => {
  document.body.innerHTML = `<span id="secret-count"></span><div id="secrets-list"></div><div id="secrets-list-view"></div>${detailView}`;
  vault = [{ name: "DISCORD_PASSWORD", service: "Discord", addedAt: 0, updatedAt: 0 }];
  patchAnswer = { ok: true, body: { ok: true, name: "DISCORD_PASSWORD" } };
});

describe("Settings → Secrets → Login page", () => {
  it("says a password with no site is asked about the first time it is filled", async () => {
    const ui = load();
    await ui.loadSecrets();
    ui.selectSecretItem("DISCORD_PASSWORD");
    expect(input().value).toBe("");
    expect(text("secret-url-status")).toContain("you are asked once, and your yes ties it to that site");
  });

  it("saves the login page with PATCH, never the value, and then shows the site it fills on", async () => {
    const ui = load();
    await ui.loadSecrets();
    ui.selectSecretItem("DISCORD_PASSWORD");
    input().value = " https://discord.com/login ";
    await ui.saveSecretUrl();
    expect(apiFetch).toHaveBeenCalledWith("/api/secrets/DISCORD_PASSWORD", expect.objectContaining({ method: "PATCH" }));
    expect(JSON.parse(apiFetch.mock.calls[0][1].body)).toEqual({ url: "https://discord.com/login" });
    expect(text("secret-url-status")).toBe("Fills on https://discord.com");
    expect(input().value).toBe("https://discord.com/login");
  });

  it("shows the server's refusal and sends nothing for an empty box", async () => {
    const ui = load();
    await ui.loadSecrets();
    ui.selectSecretItem("DISCORD_PASSWORD");
    await ui.saveSecretUrl();
    expect(apiFetch).not.toHaveBeenCalled();
    expect(text("secret-url-status")).toContain("Enter the address");

    patchAnswer = { ok: false, body: { error: "The login URL must be a web address starting with https://" } };
    input().value = "discord";
    await ui.saveSecretUrl();
    expect(text("secret-url-status")).toContain("must be a web address");
  });
});
