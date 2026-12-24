// @vitest-environment happy-dom
// The Library panel when the server refuses or cannot be reached. Runs the real
// public/js/shared-api.js and browser-library.js on a stubbed `fetch` that
// answers as src/routes/browser/{bookmarks,history}.ts and the request handler
// do: lists as arrays, a delete of an unknown id as 404 {ok:false}, everything
// else refused as {error}.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const js = join(dirname(fileURLToPath(import.meta.url)), "../public/js");
const source = ["shared-api.js", "browser-library.js"].map((name) => readFileSync(join(js, name), "utf8")).join("\n");

interface Item { id: string; url: string; title: string; ts: number; addedBy?: string }
type Answer = () => Response | Promise<Response>;

const HOSTILE = "<img src=x onerror=1>";
const NO_BOOKMARKS = "No bookmarks yet — shared between you and your agents.";
const NO_HISTORY = "No history yet.";

const json = (status: number, body: unknown) => new Response(JSON.stringify(body), { status });
const refuse = (status: number, error: string): Answer => () => json(status, { error });
const offline: Answer = () => Promise.reject(new TypeError("Failed to fetch"));

let bookmarks: Item[];
let history: Item[];
/** Overrides by "METHOD /path" prefix; anything else gets the working route. */
let answers: Record<string, Answer>;
let calls: string[];

function route(method: string, path: string, body?: string): Response {
  const [, , , kind, id] = path.split("?")[0].split("/");
  const isBookmarks = kind === "bookmarks";
  const list = isBookmarks ? bookmarks : history;
  if (method === "GET") return json(200, list);
  if (method === "POST") {
    const added = { id: "bm-new", url: JSON.parse(body!).url, title: "", ts: Date.now(), addedBy: "user" };
    bookmarks = [added, ...bookmarks];
    return json(200, added);
  }
  if (!id) { history = []; return json(200, { ok: true, cleared: list.length }); }
  const left = list.filter((item) => item.id !== id);
  const ok = left.length < list.length;
  if (isBookmarks) bookmarks = left; else history = left;
  return json(ok ? 200 : 404, { ok });
}

const flush = () => new Promise<void>((resolve) => { setTimeout(resolve, 5); });
const panel = () => document.getElementById("browser-library-panel")!;
const section = (kind: "bookmarks" | "history") => document.getElementById(`browser-library-${kind}`)!;
const message = () => {
  const el = document.getElementById("browser-library-error")!;
  return el.style.display === "none" ? "" : el.textContent!;
};
const library = () => window.laxBrowserLibrary;
async function click(label: string, within: Element = panel()) {
  const button = [...within.querySelectorAll("button")].find((b) => b.textContent === label);
  if (!button) throw new Error(`no "${label}" button`);
  button.click();
  await flush();
}
async function open() { library().open(); await flush(); }

beforeEach(() => {
  document.body.innerHTML = `
    <input id="browser-url-input" value="https://now.example/">
    <datalist id="browser-url-suggestions"></datalist>
    <div id="browser-library-panel" style="display:none"></div>`;
  bookmarks = [{ id: "bm-1", url: "https://docs.example/", title: "Docs", ts: Date.now(), addedBy: "user" }];
  history = [
    { id: "h-1", url: "https://story.example/", title: "Story", ts: Date.now() },
    { id: "h-2", url: "https://other.example/", title: "Other", ts: Date.now() },
  ];
  answers = {};
  calls = [];
  vi.stubGlobal("API", "");
  vi.stubGlobal("AUTH_TOKEN", "test");
  vi.stubGlobal("confirm", vi.fn(() => true));
  vi.stubGlobal("fetch", vi.fn(async (path: string, init: RequestInit = {}) => {
    const call = `${init.method ?? "GET"} ${path}`;
    calls.push(call);
    const override = Object.keys(answers).find((prefix) => call.startsWith(prefix));
    return override ? answers[override]() : route(init.method ?? "GET", path, init.body as string | undefined);
  }));
  new Function(source)();
});
afterEach(() => { vi.unstubAllGlobals(); });

const failures: Array<[string, Answer, string]> = [
  ["the request never arrives", offline, "could not be reached"],
  ["the server fails", refuse(500, "disk on fire"), "disk on fire"],
  ["the server refuses", refuse(401, "Unauthorized"), "Unauthorized"],
  ["the server fails without JSON", () => new Response("<h1>Bad gateway</h1>", { status: 502 }), "HTTP 502"],
  ["the answer is not a list", () => json(200, {}), "not a list"],
];
const lists = [
  { kind: "bookmarks", empty: NO_BOOKMARKS, other: "history", otherTitle: "Story", title: "Docs" },
  { kind: "history", empty: NO_HISTORY, other: "bookmarks", otherTitle: "Docs", title: "Story" },
] as const;

describe.each(lists)("loading $kind", ({ kind, empty, other, otherTitle, title }) => {
  it.each(failures)("says it failed when %s", async (_name, answer, reason) => {
    answers[`GET /api/browser/${kind}`] = answer;
    await open();
    expect(section(kind).textContent).not.toContain(empty);
    expect(section(kind).textContent).toContain(`Could not load ${kind}`);
    expect(section(kind).textContent).toContain(reason);
    expect(section(other).textContent).toContain(otherTitle);
  });

  it("loads again from Try again", async () => {
    answers[`GET /api/browser/${kind}`] = offline;
    await open();
    answers = {};
    await click("Try again", section(kind));
    expect(section(kind).textContent).toContain(title);
    expect(section(kind).textContent).not.toContain("Could not load");
  });

  it("replaces a list it can no longer read with the failure", async () => {
    await open();
    answers[`GET /api/browser/${kind}`] = offline;
    library().close();
    await open();
    expect(section(kind).textContent).toContain(`Could not load ${kind}`);
    expect(section(kind).textContent).not.toContain(empty);
  });

  it("still says an empty list is empty", async () => {
    bookmarks = [];
    history = [];
    await open();
    expect(section(kind).textContent).toBe(empty);
  });

  it("draws a hostile reason as text", async () => {
    answers[`GET /api/browser/${kind}`] = refuse(500, HOSTILE);
    await open();
    expect(section(kind).textContent).toContain(HOSTILE);
    expect(panel().querySelector("img")).toBeNull();
  });
});

const changes = [
  { name: "Remove", call: "DELETE /api/browser/bookmarks/bm-1", failed: "Could not remove bookmark", run: () => click("Remove") },
  { name: "Delete", call: "DELETE /api/browser/history/h-1", failed: "Could not delete entry", run: () => click("Delete") },
  { name: "Clear", call: "DELETE /api/browser/history", failed: "Could not clear history", run: () => click("Clear") },
  { name: "Bookmark current page", call: "POST /api/browser/bookmarks", failed: "Could not save bookmark", run: () => click("Bookmark current page") },
];

describe.each(changes)("$name", ({ call, failed, run }) => {
  it.each(failures.slice(0, 4))("tells the user and leaves the lists when %s", async (_name, answer, reason) => {
    await open();
    const before = [section("bookmarks").textContent, section("history").textContent];
    answers[call] = answer;
    await run();
    expect(calls).toContain(call);
    expect(message()).toContain(failed);
    expect(message()).toContain(reason);
    expect([section("bookmarks").textContent, section("history").textContent]).toEqual(before);
  });

  it("draws a hostile reason as text", async () => {
    await open();
    answers[call] = refuse(403, HOSTILE);
    await run();
    expect(message()).toContain(HOSTILE);
    expect(panel().querySelector("img")).toBeNull();
  });

  it("drops the message once the same change succeeds", async () => {
    await open();
    answers[call] = offline;
    await run();
    expect(message()).not.toBe("");
    answers = {};
    await run();
    expect(message()).toBe("");
  });

  it("shows a refusal that arrives after the panel was closed when it is next opened", async () => {
    await open();
    let answer!: (r: Response) => void;
    answers[call] = () => new Promise((resolve) => { answer = resolve; });
    await run();
    library().close();
    answer(json(403, { error: "not allowed" }));
    await flush();
    await open();
    expect(message()).toContain(`${failed}: not allowed`);
    library().close();
    await open();
    expect(message()).toBe("");
  });
});

describe("a delete of something the server does not have (404 {ok:false})", () => {
  it.each([["Remove", "bookmarks", "Docs"], ["Delete", "history", "Story"]] as const)(
    "%s tells the user and reads the list again", async (label, kind, title) => {
      await open();
      if (kind === "bookmarks") bookmarks = []; else history = history.slice(1);
      await click(label);
      expect(message()).toContain("the server no longer has it");
      expect(section(kind).textContent).not.toContain(title);
    });

  it.each([["Remove", "bookmarks", "bm-1", "Docs"], ["Delete", "history", "h-1", "Story"]] as const)(
    "%s keeps listing what the server still lists", async (label, kind, id, title) => {
      await open();
      answers[`DELETE /api/browser/${kind}/${id}`] = () => json(404, { ok: false });
      await click(label);
      expect(message()).not.toBe("");
      expect(section(kind).textContent).toContain(title);
    });

  it("gives the server's own reason when it has one", async () => {
    await open();
    answers["DELETE /api/browser/bookmarks/bm-1"] = refuse(404, "Not found");
    await click("Remove");
    expect(message()).toBe("Could not remove bookmark: Not found");
  });
});

describe("a change that succeeds", () => {
  const reload = ["GET /api/browser/bookmarks", "GET /api/browser/history?limit=100", "GET /api/browser/history?limit=100"];
  const shown = () => ({
    bookmarks: section("bookmarks").textContent, history: section("history").textContent, message: message(),
  });
  const docs = "Docshttps://docs.example/ · you · just nowOpenRemove";
  const story = "Storyhttps://story.example/ · just nowOpenDelete";
  const other = "Otherhttps://other.example/ · just nowOpenDelete";
  const added = "https://now.example/https://now.example/ · you · just nowOpenRemove";

  it.each([
    ["Remove", { bookmarks: NO_BOOKMARKS, history: story + other, message: "" }, 1],
    ["Delete", { bookmarks: docs, history: other, message: "" }, 0],
    ["Clear", { bookmarks: docs, history: NO_HISTORY, message: "" }, 2],
    ["Bookmark current page", { bookmarks: added + docs, history: story + other, message: "" }, 0],
  ])("%s redraws both lists without a message", async (label, expected, confirms) => {
    bookmarks[0].addedBy = "user";
    await open();
    calls = [];
    await click(label);
    expect(calls.slice(1)).toEqual(reload);
    expect(shown()).toEqual(expected);
    expect(window.confirm).toHaveBeenCalledTimes(confirms);
  });
});

it("suggests nothing when the history cannot be read", async () => {
  await library().refreshSuggestions();
  const suggestions = document.getElementById("browser-url-suggestions")!;
  expect(suggestions.children.length).toBe(2);
  answers["GET /api/browser/history"] = refuse(500, "disk on fire");
  await library().refreshSuggestions();
  expect(suggestions.children.length).toBe(0);
});

it("draws hostile titles and addresses as text", async () => {
  bookmarks = [{ id: "bm-x", url: HOSTILE, title: HOSTILE, ts: Date.now() }];
  history = [{ id: "h-x", url: HOSTILE, title: HOSTILE, ts: Date.now() }];
  await open();
  expect(section("bookmarks").textContent).toContain(HOSTILE);
  expect(section("history").textContent).toContain(HOSTILE);
  expect(panel().querySelector("img, a")).toBeNull();
});
