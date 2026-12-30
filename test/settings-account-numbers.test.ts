// @vitest-environment happy-dom
// Settings → Security → Account numbers: the real markup and script, over a
// stand-in for the route.
import { beforeEach, describe, expect, it } from "vitest";
import { readFileSync } from "node:fs";

type Status = { enabled: boolean; held: boolean };
let saved: Status;
let posts: unknown[];
let saveWorks: boolean;
let page: { loadAccountNumberGuard(): Promise<void>; toggleAccountNumberGuard(): Promise<void>; renderAccountNumberGuard(s: Status): void };
const html = readFileSync("public/app.html", "utf8");
const toggle = () => document.getElementById("account-number-guard-toggle")!;
const note = () => document.getElementById("account-number-guard-note")!.textContent;
const shownOn = () => [toggle().classList.contains("on"), toggle().getAttribute("aria-checked")];

beforeEach(() => {
  saved = { enabled: true, held: false };
  posts = [];
  saveWorks = true;
  document.body.innerHTML = (html.match(/<div id="account-number-guard-toggle"[^>]*><\/div>/)?.[0] ?? "") + (html.match(/<div[^>]*id="account-number-guard-note"[^>]*><\/div>/)?.[0] ?? "");
  const apiFetch = async (_path: string, init?: { body: string }) => {
    if (init) posts.push(JSON.parse(init.body));
    if (init && saveWorks && !saved.held) saved = { ...saved, ...JSON.parse(init.body) };
    return { ok: !init || saveWorks, json: async () => (!init || saveWorks ? saved : {}) };
  };
  const source = readFileSync("public/js/settings-account-numbers.js", "utf8");
  page = new Function("apiFetch", `${source}\nreturn { loadAccountNumberGuard, toggleAccountNumberGuard, renderAccountNumberGuard };`)(apiFetch);
});

describe("Ask before sending account numbers", () => {
  it("is loaded by the page, starts on, and turns off and on", async () => {
    expect(html).toMatch(/settings-account-numbers\.js/);
    expect(shownOn()).toEqual([true, "true"]);
    await page.loadAccountNumberGuard();
    expect(shownOn()).toEqual([true, "true"]);
    await page.toggleAccountNumberGuard();
    expect(shownOn()).toEqual([false, "false"]);
    await page.toggleAccountNumberGuard();
    expect(shownOn()).toEqual([true, "true"]);
    expect(posts).toEqual([{ enabled: false }, { enabled: true }]);
  });

  it("stays where it was, and says so, when the change is not saved", async () => {
    await page.loadAccountNumberGuard();
    saveWorks = false;
    await page.toggleAccountNumberGuard();
    expect(shownOn()).toEqual([true, "true"]);
    expect(note()).toBe("The change was not saved.");
  });

  it("follows a change made in another window, and says when it cannot be changed here", () => {
    expect(readFileSync("public/js/chat-ws-handler-misc.js", "utf8")).toMatch(/renderAccountNumberGuard\(msg\.settings\.dataEgressGuard\)/);
    page.renderAccountNumberGuard({ enabled: true, held: true });
    expect(shownOn()).toEqual([true, "true"]);
    expect(note()).toMatch(/cannot be changed here/);
  });
});
