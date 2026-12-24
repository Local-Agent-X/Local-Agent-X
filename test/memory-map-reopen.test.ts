// @vitest-environment happy-dom
// Opening the Memory tab again shows memory as it is now (public/js/memory-brain/).
// The real modules run over a stubbed /api/memory/atlas. `three` is served by the
// page, not installed, so the 3D picture itself cannot be drawn here.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

type Atlas = { total: number; clusters: unknown[]; items: unknown[]; edges: unknown[] };

const none: Atlas = { total: 0, clusters: [], items: [], edges: [] };
/** A fresh object each time, as a parsed response is. */
function atlasOf(...labels: string[]): Atlas {
  return {
    total: labels.length,
    clusters: labels.map((label, id) => ({ id, label, count: 1, cx: id, cy: 0, cz: 0 })),
    items: labels.map((label, id) => ({ id: 10 + id, snippet: "about " + label, source: "session", date: null, cluster: id })),
    edges: [],
  };
}

/** The route's answer when the topics could not be computed (src/routes/memory.ts): records, no topics. */
const noTopics = (): Atlas => ({
  total: 1, clusters: [], edges: [],
  items: [{ id: 10, snippet: "about otters", source: "session", date: null }],
});

const el = (id: string) => document.getElementById(id)!;
const topicNames = () => [...document.querySelectorAll<HTMLElement>("#mb-topics .mb-topic")].map((b) => b.title.split(" — ")[0]);
const emptyShown = () => el("mb-empty").style.display !== "none";
const statusShown = () => (el("mb-loading").style.display === "none" ? null : el("mb-loading").textContent);
const settle = () => vi.advanceTimersByTimeAsync(0);

// The browser's side: frames wait until run, and an observer hears that its
// target left the page.
const frames = new Map<number, (now: number) => void>();
let observers: Array<{ target: Element; seen: (e: Array<{ isIntersecting: boolean }>) => void; last: boolean | null }> = [];
let wheelTargets: EventTarget[] = [];
function browserPass(): void {
  for (const o of observers) {
    if (o.last === o.target.isConnected) continue;
    o.last = o.target.isConnected;
    o.seen([{ isIntersecting: o.last }]);
  }
  const due = [...frames.values()];
  frames.clear();
  for (const run of due) run(performance.now());
}

/** What /api/memory/atlas answers; the agent's card asks other routes. */
let answer: () => Promise<unknown>;
let atlasCalls = 0;
let ensure: () => Promise<void>;

beforeEach(async () => {
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
  document.body.innerHTML = '<div id="settings-modal-overlay" class="visible"><div id="stab-memory" class="active"><div id="mem-brain">'
    + '<div id="mb-hint" style="display:none"></div><div class="mem-brain-topics" id="mb-topics"></div><div id="mb-hud"></div>'
    + '<div id="mb-loading" style="display:none"></div><div id="mb-inspector" style="display:none"></div>'
    + '<div id="mb-empty" style="display:none">Your memory is forming</div></div></div></div>';
  vi.spyOn(HTMLElement.prototype, "clientWidth", "get").mockReturnValue(900);
  vi.spyOn(HTMLElement.prototype, "clientHeight", "get").mockReturnValue(500);
  vi.spyOn(console, "warn").mockImplementation(() => {});

  frames.clear();
  observers = [];
  wheelTargets = [];
  let nextFrame = 0;
  vi.stubGlobal("requestAnimationFrame", (run: (now: number) => void) => { frames.set(++nextFrame, run); return nextFrame; });
  vi.stubGlobal("cancelAnimationFrame", (id: number) => { frames.delete(id); });
  vi.stubGlobal("ResizeObserver", class { observe() {} });
  vi.stubGlobal("IntersectionObserver", class {
    constructor(private seen: (e: Array<{ isIntersecting: boolean }>) => void) {}
    observe(target: Element) { observers.push({ target, seen: this.seen, last: null }); }
  });
  const add = HTMLElement.prototype.addEventListener;
  vi.spyOn(HTMLElement.prototype, "addEventListener").mockImplementation(function (this: HTMLElement, ...args: Parameters<typeof add>) {
    if (args[0] === "wheel") wheelTargets.push(this);
    return add.apply(this, args);
  });

  atlasCalls = 0;
  answer = async () => none;
  window.apiJson = (async (path: string) => {
    if (path !== "/api/memory/atlas") throw new Error("offline");
    atlasCalls++;
    return answer();
  }) as never;
  vi.resetModules();
  ({ ensure } = await import("../public/js/memory-brain/lifecycle.js"));
});

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

describe("opening the memory map again", () => {
  it("replaces the empty message with the memories that exist now", async () => {
    await ensure();
    expect(emptyShown()).toBe(true);
    answer = async () => atlasOf("otters");
    await ensure();
    expect(topicNames()).toEqual(["otters"]);
    expect(emptyShown()).toBe(false);
    expect(el("mb-hud").textContent).toBe("1 memories in 1 topics");
  });

  it("still says memory is forming while there is none", async () => {
    await ensure();
    await ensure();
    expect(emptyShown()).toBe(true);
    expect(statusShown()).toBeNull();
  });

  it("goes back to the empty message when every memory was deleted", async () => {
    answer = async () => atlasOf("otters");
    await ensure();
    answer = async () => none;
    await ensure();
    expect(topicNames()).toEqual([]);
    expect(el("mb-hud").textContent).toBe("");
    expect(emptyShown()).toBe(true);
  });

  it("re-reads when Settings is reopened on the Memory tab, which selects no tab", async () => {
    await ensure();
    answer = async () => atlasOf("otters");
    el("settings-modal-overlay").classList.remove("visible");
    await settle();
    expect(atlasCalls).toBe(1);
    el("settings-modal-overlay").classList.add("visible");
    await settle();
    await vi.waitFor(() => expect(topicNames()).toEqual(["otters"]));
    expect(atlasCalls).toBe(2);

    el("stab-memory").classList.remove("active"); // reopened on another tab
    el("settings-modal-overlay").classList.remove("visible");
    await settle();
    el("settings-modal-overlay").classList.add("visible");
    await settle();
    expect(atlasCalls).toBe(2);
  });
});

describe("a load that fails", () => {
  it.each([
    ["the network", async () => { throw new TypeError("Failed to fetch"); }],
    ["an error body", async () => ({ error: "Internal error" })],
  ])("is not shown as empty memory, and the next open loads: %s", async (_name, fail) => {
    answer = fail;
    await ensure();
    expect(emptyShown()).toBe(false);
    expect(statusShown()).toBe("Could not load the memory map");
    answer = async () => atlasOf("otters");
    await ensure();
    expect(topicNames()).toEqual(["otters"]);
    expect(statusShown()).toBeNull();
  });

  it("takes down an empty message from an earlier open", async () => {
    await ensure();
    answer = async () => { throw new TypeError("Failed to fetch"); };
    await ensure();
    expect(emptyShown()).toBe(false);
    expect(statusShown()).toBe("Could not load the memory map");
  });

  it("keeps the map already drawn, and says once that it was not refreshed", async () => {
    answer = async () => atlasOf("otters");
    await ensure();
    answer = async () => { throw new TypeError("Failed to fetch"); };
    await ensure();
    await ensure();
    expect(topicNames()).toEqual(["otters"]);
    expect(statusShown()).toBeNull();
    expect(el("mb-hud").textContent).toBe("1 memories in 1 topics · could not refresh");
    answer = async () => atlasOf("otters");
    await ensure();
    expect(el("mb-hud").textContent).toBe("1 memories in 1 topics");
  });
});

describe("an answer with memories but no topics", () => {
  it("keeps the map already drawn, and says it was not refreshed", async () => {
    answer = async () => atlasOf("otters");
    await ensure();
    const canvas = document.querySelector("canvas");
    answer = async () => noTopics();
    await ensure();
    expect(document.querySelector("canvas")).toBe(canvas);
    expect(topicNames()).toEqual(["otters"]);
    expect(el("mb-hud").textContent).toBe("1 memories in 1 topics · could not refresh");
    expect(emptyShown()).toBe(false);
    expect(statusShown()).toBeNull();
  });

  it("is a failed load when nothing is drawn, not an empty memory, and the next good answer draws", async () => {
    answer = async () => noTopics();
    await ensure();
    expect(statusShown()).toBe("Could not load the memory map");
    expect(emptyShown()).toBe(false);
    answer = async () => none;
    await ensure();
    expect(emptyShown()).toBe(true);
    expect(statusShown()).toBeNull();
    answer = async () => noTopics();
    await ensure();
    expect(statusShown()).toBe("Could not load the memory map");
    expect(emptyShown()).toBe(false);
    answer = async () => atlasOf("otters");
    await ensure();
    expect(topicNames()).toEqual(["otters"]);
    expect(statusShown()).toBeNull();
    expect(emptyShown()).toBe(false);
  });
});

describe("one map, however often it is opened", () => {
  const running = () => {
    browserPass();
    browserPass();
    return frames.size;
  };

  it("leaves the drawn map and the open topic alone when nothing changed", async () => {
    answer = async () => atlasOf("otters", "sourdough");
    await ensure();
    const canvas = document.querySelector("canvas");
    document.querySelector<HTMLElement>(".mb-topic")!.click();
    await ensure();
    await ensure();
    expect(atlasCalls).toBe(3);
    expect([...document.querySelectorAll("canvas")]).toEqual([canvas]);
    expect(document.querySelectorAll(".mb-topic.selected")).toHaveLength(1);
    expect(el("mb-inspector").style.display).toBe("");
    expect(running()).toBe(1);
    expect(observers).toHaveLength(1);
    expect(wheelTargets).toEqual([el("mb-topics")]);
  });

  it("has one canvas, one frame loop and one set of listeners after the memories changed", async () => {
    for (const labels of [["otters"], ["otters", "sourdough"], ["otters", "sourdough", "invoices"]]) {
      answer = async () => atlasOf(...labels);
      await ensure();
      expect(running()).toBe(1);
    }
    expect(document.querySelectorAll("canvas")).toHaveLength(1);
    expect(document.querySelectorAll("#mb-topics")).toHaveLength(1);
    expect(el("mb-topics").className).toBe("mem-brain-topics");
    expect(topicNames()).toEqual(["otters", "sourdough", "invoices"]);
    expect(wheelTargets.filter((t) => (t as Element).isConnected)).toEqual([el("mb-topics")]);
  });

  it("closes a topic's list when its topic is redrawn", async () => {
    answer = async () => atlasOf("otters");
    await ensure();
    document.querySelector<HTMLElement>(".mb-topic")!.click();
    answer = async () => atlasOf("sourdough", "otters");
    await ensure();
    expect(el("mb-inspector").style.display).toBe("none");
  });

  it("frees the replaced picture's graphics context", async () => {
    const loseContext = vi.fn();
    vi.spyOn(HTMLCanvasElement.prototype, "getContext").mockReturnValue({ getExtension: () => ({ loseContext }) } as never);
    answer = async () => atlasOf("otters");
    await ensure();
    await ensure();
    expect(loseContext).not.toHaveBeenCalled();
    answer = async () => atlasOf("sourdough");
    await ensure();
    expect(loseContext).toHaveBeenCalledOnce();
  });

  it.each([
    ["an answer", (first: PromiseWithResolvers<unknown>) => first.resolve(none)],
    ["a failure", (first: PromiseWithResolvers<unknown>) => first.reject(new TypeError("Failed to fetch"))],
  ])("ignores %s to an earlier open that arrives after a newer one", async (_name, arrive) => {
    const first = Promise.withResolvers<unknown>();
    answer = () => first.promise;
    const slow = ensure();
    answer = async () => atlasOf("otters");
    await ensure();
    arrive(first);
    await slow;
    expect(topicNames()).toEqual(["otters"]);
    expect(emptyShown()).toBe(false);
    expect(statusShown()).toBeNull();
    expect(el("mb-hud").textContent).toBe("1 memories in 1 topics");
  });
});
