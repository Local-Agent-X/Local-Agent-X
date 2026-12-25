// The Ollama check in the first-run wizard (public/js/settings-onboarding.js),
// run with the page's real request helpers (public/js/shared-api.js). The fake
// server answers as the real one does: 401 without the app's token
// (src/server/request-auth.ts), and the bodies of GET /api/models/local
// (src/routes/settings/local-runtimes.ts).
import { describe, expect, it } from "vitest";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { Window } from "happy-dom";

const read = (file: string) => readFileSync(join(process.cwd(), "public", "js", file), "utf-8");

const TOKEN = "app-token";
const NOT_RUNNING = "Ollama not running. Start it with: ollama serve";
const COULD_NOT_CONNECT = "Could not connect to Ollama. Make sure it is running.";

type Call = { url: string; authorization?: string };
type Reply = { status: number; body: string };

const reply = (status: number, body: unknown): Reply => ({ status, body: JSON.stringify(body) });
const models = (...names: string[]) => reply(200, { models: names.map((name) => ({ name, size: 1, modified: "2026-12-01" })) });

function openConnectStep(pageToken = TOKEN) {
  const window = new Window({ url: "http://127.0.0.1" });
  const calls: Call[] = [];
  let answer: Reply | Error = models();
  (window as unknown as Record<string, unknown>).fetch = async (url: string, opts: { headers?: Record<string, string> } = {}) => {
    const authorization = opts.headers?.Authorization;
    calls.push({ url, authorization });
    if (answer instanceof Error) throw answer;
    const sent = authorization === `Bearer ${TOKEN}` ? answer : reply(401, { error: "Unauthorized" });
    return new Response(sent.body, { status: sent.status });
  };
  window.document.body.innerHTML = '<p id="ob-connect-status" style="color:var(--accent)"></p>';
  window.eval(`var API = ""; var AUTH_TOKEN = ${JSON.stringify(pageToken)};`);
  window.eval(read("shared-api.js"));
  window.eval(read("settings-onboarding.js"));
  const status = window.document.getElementById("ob-connect-status")!;
  const check = async (next: Reply | Error) => {
    answer = next;
    await window.eval("onboardCheckOllama()");
    return { text: status.textContent ?? "", color: status.style.color };
  };
  return { check, calls };
}

describe("the wizard's Ollama check", () => {
  it("says connected, with the count and the names, over an authenticated request", async () => {
    const { check, calls } = openConnectStep();
    const { text } = await check(models("llama3", "qwen"));
    expect(text).toBe("Ollama connected! Found 2 model(s): llama3, qwen");
    expect(calls).toEqual([{ url: "/api/models/local", authorization: `Bearer ${TOKEN}` }]);
  });

  it("names only the first few of many models", async () => {
    const { text } = await openConnectStep().check(models("a", "b", "c", "d", "e"));
    expect(text).toBe("Ollama connected! Found 5 model(s): a, b, c, …");
  });

  it("gives the pull hint when Ollama has no models", async () => {
    const { text } = await openConnectStep().check(models());
    expect(text).toBe("Ollama is running but no models found. Run: ollama pull llama3");
  });

  it("shows the server's own message when Ollama is not running", async () => {
    const { text } = await openConnectStep().check(reply(502, { error: NOT_RUNNING }));
    expect(text).toBe(NOT_RUNNING);
  });

  it("says the check failed when the server refuses it", async () => {
    const { text } = await openConnectStep("an-old-token").check(models("llama3"));
    expect(text).toBe("The Ollama check failed: Unauthorized");
  });

  it.each([
    ["a 500 with no JSON in it", { status: 500, body: "<h1>oops</h1>" }, "The Ollama check failed: HTTP 500"],
    ["a 502 with no JSON in it", { status: 502, body: "Bad Gateway" }, "The Ollama check failed: HTTP 502"],
    ["a 200 with no model list", reply(200, {}), "The Ollama check failed: unexpected reply"],
  ])("says the check failed on %s", async (_name, answer, expected) => {
    const { text } = await openConnectStep().check(answer);
    expect(text).toBe(expected);
  });

  it("says it could not connect when the request itself fails", async () => {
    const { text } = await openConnectStep().check(new TypeError("Failed to fetch"));
    expect(text).toBe(COULD_NOT_CONNECT);
  });

  it("colors a failure as one, and clears that once a later check connects", async () => {
    const { check } = openConnectStep();
    expect((await check(reply(502, { error: NOT_RUNNING }))).color).toContain("--err");
    expect((await check(models("llama3"))).color).toContain("--accent");
  });
});
