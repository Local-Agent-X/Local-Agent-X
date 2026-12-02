// @vitest-environment happy-dom
//
// Moving an agent in the user's order from the keyboard (public/js/personal-agent-order.js):
// Alt+↑ / Alt+↓ on an agent saves the list with it moved, which every list then shows.
import { describe, it, expect, beforeEach } from "vitest";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";

const here = dirname(fileURLToPath(import.meta.url));
type Order = { wire(container: Element, selector: string, across: boolean): void; mark(item: HTMLElement, id: string): void };

let sent: unknown[];
let order: Order;

beforeEach(() => {
  sent = [];
  const g = globalThis as unknown as Record<string, unknown>;
  g.apiFetch = async (_url: string, init: { body: string }) => { sent.push(JSON.parse(init.body)); return { ok: true }; };
  order = new Function(`${readFileSync(join(here, "../public/js/personal-agent-order.js"), "utf8")}; return laxAgentOrder;`)() as Order;
  document.body.innerHTML = '<div id="list"></div>';
  const list = document.getElementById("list")!;
  for (const [id, name] of [["tpl-mya", "Mya"], ["tpl-donna", "Donna"], ["tpl-bob", "Bob"]]) {
    const row = document.createElement("div");
    row.className = "agent-item";
    row.tabIndex = 0;
    row.textContent = name;
    order.mark(row, id);
    list.appendChild(row);
  }
  order.wire(list, ".agent-item[data-agent-id]", false);
});

const press = (id: string, key: string) =>
  document.querySelector(`[data-agent-id="${id}"]`)!.dispatchEvent(new KeyboardEvent("keydown", { key, altKey: true, bubbles: true, cancelable: true }));

describe("moving an agent in the user's order", () => {
  it("Alt+↑ moves it above the one before it, and saves the whole order", () => {
    press("tpl-donna", "ArrowUp");
    expect(sent).toEqual([{ ids: ["tpl-donna", "tpl-mya", "tpl-bob"] }]);
  });

  it("does nothing past either end, or without Alt", () => {
    press("tpl-mya", "ArrowUp");
    press("tpl-bob", "ArrowDown");
    document.querySelector('[data-agent-id="tpl-donna"]')!.dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowUp", bubbles: true }));
    expect(sent).toEqual([]);
  });

  it("marks each agent draggable", () => {
    expect((document.querySelector('[data-agent-id="tpl-bob"]') as HTMLElement).draggable).toBe(true);
  });
});
