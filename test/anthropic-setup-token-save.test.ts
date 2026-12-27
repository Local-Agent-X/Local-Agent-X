// Saving a Claude setup-token in Settings (public/js/settings-anthropic.js), run
// with the page's real request helpers (public/js/shared-api.js). The fake
// server answers in the shapes of POST /api/auth/anthropic/setup-token
// (src/routes/bridges/auth/anthropic.ts) and the refusals in front of it.
import { describe, expect, it } from "vitest";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { Window, type HTMLButtonElement, type HTMLInputElement } from "happy-dom";

const read = (file: string) => readFileSync(join(import.meta.dirname, "../public/js", file), "utf8");

const TOKEN = "not-a-real-token";
const SAVE = "/api/auth/anthropic/setup-token";
const STATUS = "/api/auth/anthropic/status";

type Answer = { status: number; body: unknown } | Error;

const REFUSALS: Array<[string, Answer, string]> = [
  ["a 400", { status: 400, body: { error: "Anthropic setup-token looks invalid." } }, "Anthropic setup-token looks invalid."],
  ["a 401", { status: 401, body: { error: "Unauthorized" } }, "Unauthorized"],
  ["an empty reply", { status: 200, body: {} }, "the server did not confirm the save"],
  ["a request that never reached the server", new TypeError("Failed to fetch"), "Failed to fetch"],
];

function openSettings() {
  const window = new Window({ url: "http://127.0.0.1" });
  const doc = window.document;
  doc.body.innerHTML = `
    <div id="anthropic-auth-status"></div>
    <input id="anthropic-setup-token" type="password">
    <button id="btn-anthropic-save-token">Save Token</button>`;
  let answer: Answer = new Error("no answer set");
  let connected = false;
  let pickerRefreshes = 0;
  const posts: unknown[] = [];
  Object.assign(window, {
    refreshProviderPicker: () => { pickerRefreshes++; },
    fetch: async (url: string, opts: { method?: string; body?: string } = {}) => {
      if (url === STATUS) return new Response(JSON.stringify({ authenticated: connected, method: connected ? "token" : "none" }));
      if (url !== SAVE || opts.method !== "POST") throw new Error(`unexpected request ${url}`);
      posts.push(JSON.parse(opts.body ?? "null"));
      if (answer instanceof Error) throw answer;
      connected = answer.status === 200 && (answer.body as { ok?: boolean }).ok === true;
      return new Response(JSON.stringify(answer.body), { status: answer.status });
    },
  });
  window.eval([
    'var API = ""; var AUTH_TOKEN = "app-token";',
    ...["shared-escape.js", "shared-api.js", "settings-anthropic.js"].map(read),
  ].join("\n"));
  const input = doc.getElementById("anthropic-setup-token") as unknown as HTMLInputElement;
  const button = doc.getElementById("btn-anthropic-save-token") as unknown as HTMLButtonElement;
  const badge = doc.getElementById("anthropic-auth-status")!;
  input.value = TOKEN;
  return {
    posts,
    save: async (next: Answer) => {
      answer = next;
      await window.eval("saveAnthropicSetupToken()");
    },
    state: () => ({
      token: input.value,
      badge: badge.className,
      says: badge.textContent!.trim(),
      button: [button.textContent, button.disabled],
      pickerRefreshes,
    }),
  };
}

const SAVED = {
  token: "",
  badge: "status-badge ok",
  says: "Connected — setup-token · direct HTTPS, plan-billed",
  button: ["Save Token", false],
  pickerRefreshes: 1,
};

describe("saving a Claude setup-token in Settings", () => {
  it("clears the field and shows the connection once the server confirms the save", async () => {
    const settings = openSettings();
    await settings.save({ status: 200, body: { ok: true, method: "token" } });
    expect(settings.posts).toEqual([{ token: TOKEN }]);
    expect(settings.state()).toEqual(SAVED);
  });

  it.each(REFUSALS)("keeps the token and says why on %s", async (_name, answer, reason) => {
    const settings = openSettings();
    await settings.save(answer);
    expect(settings.state()).toEqual({
      token: TOKEN, badge: "status-badge err", says: reason, button: ["Save Token", false], pickerRefreshes: 0,
    });
  });

  it("saves on a retry after a refusal", async () => {
    const settings = openSettings();
    await settings.save({ status: 400, body: { error: "no" } });
    await settings.save({ status: 200, body: { ok: true, method: "token" } });
    expect(settings.posts).toEqual([{ token: TOKEN }, { token: TOKEN }]);
    expect(settings.state()).toEqual(SAVED);
  });
});
