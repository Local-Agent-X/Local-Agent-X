// @vitest-environment happy-dom
// The Memory tab's topic map: bubbles sized by memories that never overlap, and a
// click that lists the topic's own memories (public/js/memory-brain/).
import { beforeEach, describe, expect, it, vi } from "vitest";
import { layoutTopics } from "../public/js/memory-brain/topic-layout.js";

interface Topic { id: number; label: string; count: number; cx: number; cy: number }

function topics(n: number, at: (i: number) => [number, number]): Topic[] {
  return Array.from({ length: n }, (_, i) => ({ id: i, label: "topic " + i, count: 800 + i * 80, cx: at(i)[0], cy: at(i)[1] }));
}

describe("layoutTopics", () => {
  const cases: Array<[string, Topic[], number, number]> = [
    ["a wide panel", topics(21, (i) => [Math.sin(i), Math.cos(i * 2)]), 1240, 520],
    ["a phone", topics(28, (i) => [Math.sin(i), Math.cos(i * 2)]), 320, 560],
    ["topics at one position", topics(28, () => [0, 0]), 1240, 520],
    ["one topic holding nearly everything", [...topics(8, (i) => [i, 0]), { id: 99, label: "big", count: 90000, cx: 3, cy: 0 }], 900, 480],
  ];
  it.each(cases)("keeps bubbles apart and inside: %s", (_name, list, width, height) => {
    const placed = [...layoutTopics(list, width, height).values()];
    expect(placed).toHaveLength(list.length);
    placed.forEach((a, i) => {
      expect(a.x - a.r).toBeGreaterThanOrEqual(0);
      expect(a.x + a.r).toBeLessThanOrEqual(width);
      expect(a.y - a.r).toBeGreaterThanOrEqual(0);
      expect(a.y + a.r).toBeLessThanOrEqual(height);
      for (const b of placed.slice(i + 1)) expect(Math.hypot(a.x - b.x, a.y - b.y)).toBeGreaterThanOrEqual(a.r + b.r);
    });
  });

  it("gives a topic with four times the memories twice the radius", () => {
    const at = layoutTopics([{ id: 1, count: 1000, cx: 0, cy: 0 }, { id: 2, count: 4000, cx: 1, cy: 1 }], 1000, 500);
    expect(at.get(2)!.r / at.get(1)!.r).toBeCloseTo(2);
  });
});

describe("the Memory tab", () => {
  const atlas = {
    total: 3,
    clusters: [
      { id: 0, label: "kelp · otters", count: 2, cx: 0, cy: 0 },
      { id: 1, label: "sourdough", count: 1, cx: 1, cy: 1 },
      { id: 2, label: "invoices", count: 1, cx: 1, cy: 0 },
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
  const bubble = (name: string) => [...document.querySelectorAll<HTMLElement>(".mb-topic")].find((b) => b.title.startsWith(name))!;

  beforeEach(() => {
    document.body.innerHTML = '<div id="mem-brain"><div id="mb-hint"></div><div id="mb-topics"></div><div id="mb-hud"></div>'
      + '<div id="mb-loading"></div><div id="mb-inspector" style="display:none"></div><div id="mb-empty" style="display:none"></div></div>';
    Object.defineProperty(el("mb-topics"), "clientWidth", { value: 900 });
    Object.defineProperty(el("mb-topics"), "clientHeight", { value: 500 });
    vi.stubGlobal("ResizeObserver", class { observe() {} });
    apiJson.mockReset().mockResolvedValue(atlas);
    window.apiJson = apiJson;
  });

  it("lists only the clicked topic's memories, as text", async () => {
    await open();
    expect(el("mb-hud").textContent).toBe("3 memories in 3 topics");
    bubble("sourdough").click();
    const rows = [...document.querySelectorAll(".mbi-text")].map((r) => r.textContent);
    expect(rows).toEqual(["<b>feed</b> the starter"]);
    expect(bubble("sourdough").classList.contains("selected")).toBe(true);
    document.querySelector<HTMLElement>(".mbi-close")!.click();
    expect(el("mb-inspector").style.display).toBe("none");
    expect(bubble("sourdough").classList.contains("selected")).toBe(false);
  });

  it("shows a topic's links while it is focused, and dims the rest", async () => {
    await open();
    bubble("kelp").dispatchEvent(new Event("focus"));
    expect(document.querySelectorAll("#mb-topics line")).toHaveLength(1);
    expect(bubble("sourdough").classList.contains("dim")).toBe(false);
    expect(bubble("invoices").classList.contains("dim")).toBe(true);
    bubble("kelp").dispatchEvent(new Event("blur"));
    expect(document.querySelectorAll("#mb-topics line")).toHaveLength(0);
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
