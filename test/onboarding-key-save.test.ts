// The saves on the first-run wizard's connect step (public/js/settings-onboarding.js),
// run in the real wizard with the page's real request helpers
// (public/js/shared-api.js). The fake server answers in the shapes of
// POST /api/secrets (src/routes/bridges/secrets.ts), POST /api/settings
// (src/routes/settings/preferences.ts), POST /api/ollama/test-cloud
// (src/routes/settings/local-runtimes.ts) and the refusals in front of them
// (src/server/request-auth.ts).
import { describe, expect, it } from "vitest";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { Window, type HTMLInputElement } from "happy-dom";

const read = (file: string) => readFileSync(join(process.cwd(), "public", "js", file), "utf-8");

const KEY = "not-a-real-key";
const ADDRESS = "https://api.example.com/v1";
const SECRETS = "/api/secrets";
const SETTINGS = "/api/settings";
const TEST_CLOUD = "/api/ollama/test-cloud";

type Reply = { status: number; body: string };
type Answers = Record<string, Reply | Error>;
type Post = { url: string; body: unknown };

const reply = (status: number, body: unknown): Reply => ({ status, body: JSON.stringify(body) });
const saved = (name: string) => reply(200, { ok: true, name });
const DOWN = new TypeError("Failed to fetch");

const REFUSALS: Array<[string, Reply | Error, string]> = [
  ["a 400", reply(400, { error: "name and value are required" }), "name and value are required"],
  ["a 401", reply(401, { error: "Unauthorized" }), "Unauthorized"],
  ["a 403", reply(403, { error: 'Role "user" cannot access /api/secrets', userHint: "a hint" }), 'Role "user" cannot access /api/secrets'],
  ["a 500", reply(500, { error: "store unavailable" }), "store unavailable"],
  ["an ok:false with no reason", reply(200, { ok: false }), "the server did not confirm the save"],
  ["an empty reply", reply(200, {}), "the server did not confirm the save"],
  ["a request that never reached the server", DOWN, "Failed to fetch"],
];

/** The wizard on its connect step for `provider`, reached by picking it. */
function openWizard(provider: string) {
  const window = new Window({ url: "http://127.0.0.1" });
  const posts: Post[] = [];
  let answers: Answers = {};
  (window as unknown as Record<string, unknown>).fetch = async (url: string, opts: { method?: string; body?: string } = {}) => {
    if (opts.method !== "POST") return new Response("{}", { status: 200 });
    posts.push({ url, body: JSON.parse(opts.body ?? "null") });
    const answer = answers[url];
    if (!answer) throw new Error(`unexpected POST ${url}`);
    if (answer instanceof Error) throw answer;
    return new Response(answer.body, { status: answer.status });
  };
  // One eval, as the page's scripts share their top-level names; the last line
  // is the test's way to read the wizard's own state.
  window.eval([
    'var API = ""; var AUTH_TOKEN = "app-token";',
    ...["shared-api.js", "settings-onboarding-oauth.js", "settings-onboarding.js"].map(read),
    "function wizardState() { return { step: _onboardStep, provider: _onboardProvider }; }",
  ].join("\n"));
  window.eval("showOnboarding(); onboardStep(1);");
  window.eval(`selectOnboardProvider(${JSON.stringify(provider)})`);
  const doc = window.document;
  const key = doc.getElementById("ob-api-key") as unknown as HTMLInputElement;
  key.value = KEY;
  const status = doc.getElementById("ob-connect-status")!;
  const button = [...doc.querySelectorAll("#ob-connect-content button")].find((b) => /^(Save|Save Key|Connect)$/.test(b.textContent ?? ""))!;
  /** Runs what the step's save button runs, with the server answering `next`. */
  const save = async (next: Answers) => {
    answers = next;
    posts.length = 0;
    await window.eval(button.getAttribute("onclick")!);
    return status.textContent ?? "";
  };
  return {
    save, posts, key, status,
    typeAddress: () => { (doc.getElementById("ob-custom-url") as unknown as HTMLInputElement).value = ADDRESS; },
    state: () => ({
      key: key.value,
      saysSaved: key.placeholder.includes("(saved)"),
      buttonDisabled: button.hasAttribute("disabled"),
      ...(window.eval("wizardState()") as { step: number; provider: string }),
    }),
  };
}

const untouched = (provider: string) => ({ key: KEY, saysSaved: false, buttonDisabled: false, step: 2, provider });

describe("saving an API key in the wizard", () => {
  it("says it was saved once the server confirms it, and finishes on the key's provider", async () => {
    const wizard = openWizard("codex");
    expect(await wizard.save({ [SECRETS]: saved("OPENAI_API_KEY") })).toBe("Key saved securely! Click Next to continue.");
    expect(wizard.posts).toEqual([{ url: SECRETS, body: { name: "OPENAI_API_KEY", value: KEY } }]);
    expect(wizard.state()).toEqual({ key: "", saysSaved: true, buttonDisabled: false, step: 2, provider: "openai" });
  });

  it.each(REFUSALS)("says it was NOT saved, and why, on %s", async (_name, answer, reason) => {
    const wizard = openWizard("codex");
    expect(await wizard.save({ [SECRETS]: answer })).toBe(`Your API key was NOT saved: ${reason}`);
    expect(wizard.status.style.color).toContain("--err");
    expect(wizard.state()).toEqual(untouched("codex"));
  });

  it("says it was NOT saved when the reply is not JSON", async () => {
    const wizard = openWizard("codex");
    expect(await wizard.save({ [SECRETS]: { status: 500, body: "<h1>oops</h1>" } })).toMatch(/^Your API key was NOT saved: /);
    expect(wizard.state()).toEqual(untouched("codex"));
  });

  it("shows the reason as text, never as HTML", async () => {
    const wizard = openWizard("codex");
    const text = await wizard.save({ [SECRETS]: reply(500, { error: "<img src=x onerror=1>" }) });
    expect(text).toBe("Your API key was NOT saved: <img src=x onerror=1>");
    expect(wizard.status.children.length).toBe(0);
  });

  it("saves on a retry with the same key after a refusal", async () => {
    const wizard = openWizard("codex");
    await wizard.save({ [SECRETS]: reply(500, { error: "store unavailable" }) });
    expect(await wizard.save({ [SECRETS]: saved("OPENAI_API_KEY") })).toBe("Key saved securely! Click Next to continue.");
    expect(wizard.posts).toEqual([{ url: SECRETS, body: { name: "OPENAI_API_KEY", value: KEY } }]);
    expect(wizard.status.style.color).toContain("--accent");
  });
});

describe("saving a custom provider in the wizard", () => {
  it("says it was saved once the server confirms the address and the key", async () => {
    const wizard = openWizard("custom");
    wizard.typeAddress();
    expect(await wizard.save({ [SETTINGS]: reply(200, { ok: true }), [SECRETS]: saved("CUSTOM_API_KEY") })).toBe("Saved! Click Next to continue.");
    expect(wizard.posts).toEqual([
      { url: SETTINGS, body: { customBaseUrl: ADDRESS } },
      { url: SECRETS, body: { name: "CUSTOM_API_KEY", value: KEY } },
    ]);
    expect(wizard.state()).toEqual({ key: "", saysSaved: true, buttonDisabled: false, step: 2, provider: "custom" });
  });

  it.each(REFUSALS)("says neither was saved when the address gets %s", async (_name, answer, reason) => {
    const wizard = openWizard("custom");
    wizard.typeAddress();
    expect(await wizard.save({ [SETTINGS]: answer })).toBe(`The address and your API key were NOT saved: ${reason}`);
    expect(wizard.posts.map((p) => p.url)).toEqual([SETTINGS]);
    expect(wizard.state()).toEqual(untouched("custom"));
  });

  it.each(REFUSALS)("says only the address was saved when the key gets %s", async (_name, answer, reason) => {
    const wizard = openWizard("custom");
    wizard.typeAddress();
    expect(await wizard.save({ [SETTINGS]: reply(200, { ok: true }), [SECRETS]: answer }))
      .toBe(`The address was saved, but your API key was NOT saved: ${reason}`);
    expect(wizard.state()).toEqual(untouched("custom"));
  });

  it("speaks only of the key when no address was typed", async () => {
    const wizard = openWizard("custom");
    expect(await wizard.save({ [SECRETS]: reply(500, { error: "store unavailable" }) })).toBe("Your API key was NOT saved: store unavailable");
  });
});

describe("connecting Ollama Cloud in the wizard", () => {
  const connected = reply(200, { ok: true, modelCount: 2, models: ["a", "b"] });

  it("says connected once the key is saved and works", async () => {
    const wizard = openWizard("ollama-cloud");
    expect(await wizard.save({ [SECRETS]: saved("OLLAMA_CLOUD_API_KEY"), [TEST_CLOUD]: connected })).toBe("Connected · 2 models. Click Next to continue.");
    expect(wizard.state()).toEqual({ key: "", saysSaved: true, buttonDisabled: false, step: 2, provider: "ollama-cloud" });
  });

  it.each(REFUSALS)("says the key was NOT saved, though an older one still works, on %s", async (_name, answer, reason) => {
    const wizard = openWizard("ollama-cloud");
    expect(await wizard.save({ [SECRETS]: answer, [TEST_CLOUD]: connected })).toBe(`Your API key was NOT saved: ${reason}`);
    expect(wizard.posts.map((p) => p.url)).toEqual([SECRETS]);
    expect(wizard.state()).toEqual(untouched("ollama-cloud"));
  });

  it("still says why a saved key did not connect", async () => {
    const wizard = openWizard("ollama-cloud");
    expect(await wizard.save({ [SECRETS]: saved("OLLAMA_CLOUD_API_KEY"), [TEST_CLOUD]: reply(200, { ok: false, error: "cloud Ollama returned 401" }) }))
      .toBe("Failed: cloud Ollama returned 401");
    expect(wizard.state()).toEqual(untouched("ollama-cloud"));
  });
});
