// @vitest-environment happy-dom
// The Memory tab's topic map: topics as balls inside a brain that never overlap,
// names that never cover each other, and a click that lists the topic's own
// memories (public/js/memory-brain/). `three` is served by the page, not installed,
// so the picture cannot load here: every Memory tab case is also the no-WebGL case.
import { beforeEach, describe, expect, it, vi } from "vitest";
import { INNER, layoutTopics } from "../public/js/memory-brain/topic-layout.js";
import { cortex } from "../public/js/memory-brain/brain-shape.js";
import { createView } from "../public/js/memory-brain/view.js";
import { createNames } from "../public/js/memory-brain/topic-names.js";

type Vec = [number, number, number];
interface Topic { id: number; label: string; count: number; cx: number; cy: number; cz: number }

function topics(n: number, at: (i: number) => Vec): Topic[] {
  return Array.from({ length: n }, (_, i) => {
    const [cx, cy, cz] = at(i);
    return { id: i, label: "topic " + i, count: 800 + i * 80, cx, cy, cz };
  });
}

describe("layoutTopics", () => {
  const cases: Array<[string, Topic[]]> = [
    ["many topics", topics(28, (i) => [Math.sin(i), Math.cos(i * 2), Math.sin(i * 3)])],
    ["topics at one position", topics(28, () => [0, 0, 0])],
    ["one topic holding nearly everything", [...topics(8, (i) => [i, 0, 0]), { id: 99, label: "big", count: 90000, cx: 3, cy: 0, cz: 0 }]],
    ["a single topic", topics(1, () => [0, 0, 0])],
  ];
  it.each(cases)("keeps topics apart and inside the brain: %s", (_name, list) => {
    const placed = [...layoutTopics(list).values()] as Array<{ p: Vec; r: number }>;
    expect(placed).toHaveLength(list.length);
    placed.forEach((a, i) => {
      const out = Math.hypot(...a.p.map((v, k) => (v - INNER.center[k]) / (INNER.radii[k] - a.r)));
      expect(out).toBeLessThanOrEqual(1.0001);
      for (const b of placed.slice(i + 1)) {
        expect(Math.hypot(...a.p.map((v, k) => v - b.p[k]))).toBeGreaterThanOrEqual(a.r + b.r);
      }
    });
  });

  it("gives a topic with eight times the memories twice the radius", () => {
    const at = layoutTopics([{ id: 1, count: 1000, cx: 0, cy: 0, cz: 0 }, { id: 2, count: 8000, cx: 1, cy: 1, cz: 1 }]);
    expect(at.get(2)!.r / at.get(1)!.r).toBeCloseTo(2);
  });

  it("does not let one unusual topic squeeze the others together", () => {
    const xs = [...layoutTopics([...topics(9, (i) => [i / 100, 0, 0]), { id: 9, label: "odd", count: 800, cx: 50, cy: 0, cz: 0 }]).values()]
      .slice(0, 9).map(({ p }) => p[0]);
    expect(Math.max(...xs) - Math.min(...xs)).toBeGreaterThan(INNER.radii[0]);
  });
});

describe("the brain's surface", () => {
  it("encloses the space the topics are laid out in", () => {
    for (let i = 0; i < 2000; i++) {
      const y = 1 - (2 * i + 1) / 2000;
      const flat = Math.sqrt(1 - y * y);
      const { p } = cortex([flat * Math.cos(i * 2.4), y, flat * Math.sin(i * 2.4)]) as { p: Vec };
      expect(Math.hypot(...p.map((v, k) => (v - INNER.center[k]) / INNER.radii[k]))).toBeGreaterThan(1);
    }
  });
});

describe("the view", () => {
  function settled(act: (view: ReturnType<typeof createView>) => void = () => {}) {
    const view = createView();
    view.resize(1000, 500);
    act(view);
    for (let i = 0; i < 200; i++) view.step(0.05, false);
    return view;
  }

  it("fits the whole brain in a wide panel and in a phone's", () => {
    for (const [width, height] of [[1000, 500], [340, 600]]) {
      const view = settled((v) => v.resize(width, height));
      for (const p of [[1.4, 0, 0], [-1.4, 0, 0], [0, 0.95, 0], [0, -0.9, 0]]) {
        const at = view.project(p);
        expect(at.x).toBeGreaterThan(0);
        expect(at.x).toBeLessThan(width);
        expect(at.y).toBeGreaterThan(0);
        expect(at.y).toBeLessThan(height);
      }
    }
  });

  it("brings an opened topic to the middle, on the near side", () => {
    const p: Vec = [-0.7, 0.2, -0.4];
    const view = settled((v) => v.flyTo({ p, r: 0.2 }));
    const at = view.project(p);
    expect(at.x).toBeCloseTo(500, 0);
    expect(at.y).toBeCloseTo(250, 0);
    expect(at.depth).toBeLessThan(view.project([0, 0, 0]).depth);
  });
});

describe("topic names", () => {
  it("shows the nearer of two names that would overlap, and always the active one", () => {
    const stage = document.createElement("div");
    const names = createNames(stage, topics(3, () => [0, 0, 0]), { open() {}, hover() {} });
    const buttons = [...stage.querySelectorAll<HTMLElement>(".mb-topic")];
    for (const b of buttons) {
      Object.defineProperty(b, "offsetWidth", { value: 80 });
      Object.defineProperty(b, "offsetHeight", { value: 20 });
    }
    names.measure();
    const spots = new Map([[0, { x: 100, y: 100, depth: 5 }], [1, { x: 130, y: 105, depth: 3 }], [2, { x: 300, y: 100, depth: 6 }]]);
    const hidden = () => buttons.map((b) => b.classList.contains("behind"));
    names.place(spots, null);
    expect(hidden()).toEqual([true, false, false]);
    names.place(spots, 0);
    expect(hidden()).toEqual([false, true, false]);
  });
});

describe("the Memory tab", () => {
  const atlas = {
    total: 3,
    clusters: [
      { id: 0, label: "kelp · otters", count: 2, cx: 0, cy: 0, cz: 0 },
      { id: 1, label: "sourdough", count: 1, cx: 1, cy: 1, cz: 1 },
      { id: 2, label: "invoices", count: 1, cx: 1, cy: 0, cz: 0 },
    ],
    edges: [[0, 1, 1]],
    items: [
      { id: 10, snippet: "otters eat urchins", cluster: 0, date: "2026-01-02" },
      { id: 11, snippet: "<b>feed</b> the starter", cluster: 1, date: null },
    ],
  };
  const apiJson = vi.fn();

  async function open(): Promise<void> {
    vi.resetModules();
    const { ensure } = await import("../public/js/memory-brain/lifecycle.js");
    await ensure();
  }
  const el = (id: string) => document.getElementById(id)!;
  const name = (name: string) => [...document.querySelectorAll<HTMLElement>(".mb-topic")].find((b) => b.title.startsWith(name))!;

  beforeEach(() => {
    document.body.innerHTML = '<div id="mem-brain"><div id="mb-hint"></div><div id="mb-topics"></div><div id="mb-hud"></div>'
      + '<div id="mb-loading"></div><div id="mb-inspector" style="display:none"></div><div id="mb-empty" style="display:none"></div></div>';
    Object.defineProperty(el("mb-topics"), "clientWidth", { value: 900 });
    Object.defineProperty(el("mb-topics"), "clientHeight", { value: 500 });
    vi.stubGlobal("ResizeObserver", class { observe() {} });
    vi.stubGlobal("IntersectionObserver", class {
      constructor(private seen: (entries: Array<{ isIntersecting: boolean }>) => void) {}
      observe() { this.seen([{ isIntersecting: true }]); }
    });
    vi.spyOn(console, "warn").mockImplementation(() => {});
    apiJson.mockReset().mockResolvedValue(atlas);
    window.apiJson = apiJson;
  });

  it("lists only the clicked topic's memories, as text", async () => {
    await open();
    expect(el("mb-hud").textContent).toBe("3 memories in 3 topics");
    name("sourdough").click();
    const rows = [...document.querySelectorAll(".mbi-text")].map((r) => r.textContent);
    expect(rows).toEqual(["<b>feed</b> the starter"]);
    expect(name("sourdough").classList.contains("selected")).toBe(true);
    document.querySelector<HTMLElement>(".mbi-close")!.click();
    expect(el("mb-inspector").style.display).toBe("none");
    expect(name("sourdough").classList.contains("selected")).toBe(false);
  });

  it("lights a focused topic and its related topics, and dims the rest", async () => {
    await open();
    name("kelp").dispatchEvent(new Event("focus"));
    expect(name("kelp").classList.contains("active")).toBe(true);
    expect(name("sourdough").classList.contains("dim")).toBe(false);
    expect(name("invoices").classList.contains("dim")).toBe(true);
    name("kelp").dispatchEvent(new Event("blur"));
    expect(document.querySelectorAll(".mb-topic.dim, .mb-topic.active")).toHaveLength(0);
  });

  it("invites a new user to start when nothing is remembered yet", async () => {
    apiJson.mockResolvedValue({ total: 0, clusters: [], items: [], edges: [] });
    await open();
    expect(el("mb-empty").style.display).toBe("");
  });

  it("says a failed load failed, not that memory is empty", async () => {
    apiJson.mockResolvedValue({ error: "Unauthorized" });
    await open();
    expect(el("mb-loading").textContent).toBe("Could not load the memory map");
    expect(el("mb-empty").style.display).toBe("none");
  });
});
