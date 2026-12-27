// A mission's id is read back from a jobs file that can be edited by hand or
// written by a sync pull, so it can be anything. Here the real scripts draw the
// key plan in a window where inline handlers run, and every row is hovered and
// its Remove clicked: an id may only ever be data handed on unchanged.
//
// The page's one esc() escapes quotes. Each case also runs under a weak one that
// leaves them alone, put in force here, so the key plan is safe by its own quoting.
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { Window } from "happy-dom";
import { describe, expect, it, vi } from "vitest";
import { WEAK_PAGE_ESC } from "./helpers/weak-page-esc.js";

const script = (name: string) => readFileSync(join(process.cwd(), "public", "js", `${name}.js`), "utf-8");

const PAGE = ["shared-escape", "cron", "cron-secret-plan", "protocols"].map(script);
const ESCAPES: Array<[string, string[], string]> = [
  ["the page's own esc", PAGE, "&quot;&#39;"],
  ["a weak esc that leaves quotes alone", [...PAGE, WEAK_PAGE_ESC], `"'`],
];
const HOSTILE = [`x" onmouseover="window.pwned=1" y="`, `a');window.__planted=1;('`];
const CASES = ESCAPES.flatMap(([label, scripts, quotes]) =>
  ["cron_abc123", ...HOSTILE].map((id) => ({ label, scripts, quotes, id })));

const PLAN = [
  { name: "GITHUB_TOKEN", destination: "https://api.github.com" },
  { name: "SUPABASE_MGMT_TOKEN", destination: "https://api.supabase.com" },
];

function openPage(scripts: string[], quotes: string) {
  const window = new Window({
    url: "http://127.0.0.1",
    settings: { enableJavaScriptEvaluation: true, suppressInsecureJavaScriptEnvironmentWarning: true },
  });
  const doc = window.document;
  doc.body.innerHTML = '<div id="cron-detail-keys"></div><div id="editor"></div>';
  const runtime = window as unknown as Record<string, any>;
  for (const source of scripts) window.eval(source);
  expect(runtime.esc(`"'`)).toBe(quotes);
  runtime.apiJson = vi.fn(async () => ({ ok: true }));
  runtime.refreshSelectedCronJob = vi.fn(async () => undefined);
  runtime.confirm = () => true;
  runtime.alert = vi.fn();
  const buttons = (host: string) => [...doc.querySelectorAll(`#${host} button`)] as unknown as HTMLButtonElement[];
  const hoverAll = () => {
    for (const el of doc.querySelectorAll("body *")) el.dispatchEvent(new window.MouseEvent("mouseover", { bubbles: true }));
  };
  const expectNothingRan = () => expect([runtime.pwned, runtime.__planted]).toEqual([undefined, undefined]);
  return { window, doc, runtime, buttons, hoverAll, expectNothingRan };
}

function drawDetail(scripts: string[], quotes: string, id: string) {
  const page = openPage(scripts, quotes);
  page.runtime.storedJob = { id, name: "Nightly", secretPlan: PLAN };
  page.window.eval("cronJobs = [storedJob]");
  page.runtime.renderCronSecretPlanDetail(page.runtime.storedJob);
  return page;
}

/** Every element drawn, with its attribute names and its handlers' text. */
const shape = (page: ReturnType<typeof openPage>) =>
  [...page.doc.querySelectorAll("#cron-detail-keys *")].map((el) =>
    [el.tagName, ...[...el.attributes].map((a) => (a.name.startsWith("on") ? `${a.name}=${a.value}` : a.name))]);

describe("a stored mission id in the key plan", () => {
  it.each(CASES)("is handed to Remove exactly, once, and never runs: $id under $label", async ({ scripts, quotes, id }) => {
    const page = drawDetail(scripts, quotes, id);
    const remove = vi.fn(page.runtime.removeCronPlanPair);
    page.runtime.removeCronPlanPair = remove;

    page.hoverAll();
    page.buttons("cron-detail-keys")[1].click();

    page.expectNothingRan();
    expect(remove.mock.calls).toEqual([[id, 1]]);
    await vi.waitFor(() => expect(page.runtime.refreshSelectedCronJob).toHaveBeenCalledTimes(1));
    expect(page.runtime.apiJson).toHaveBeenCalledTimes(1);
    const [path, request] = page.runtime.apiJson.mock.calls[0];
    expect(path).toBe(`/api/cron/${encodeURIComponent(id)}`);
    expect(JSON.parse(request.body)).toEqual({ secretPlan: [PLAN[0]] });
    page.expectNothingRan();
  });

  it.each(CASES)("draws the same elements and handlers as an ordinary id: $id under $label", ({ scripts, quotes, id }) => {
    expect(shape(drawDetail(scripts, quotes, id))).toEqual(shape(drawDetail(scripts, quotes, "cron_ordinary")));
  });
});

describe("the key plan editor's Remove", () => {
  it.each(ESCAPES)("takes out the pair it stands beside, under %s", async (_label, scripts, quotes) => {
    const page = openPage(scripts, quotes);
    page.runtime.apiJson = vi.fn(async () => []);
    await page.runtime.mountCronSecretPlan("editor", PLAN);
    page.buttons("editor")[1].click();
    expect(page.runtime.cronSecretPlanOf("editor")).toEqual([PLAN[0]]);
  });
});