import { describe, expect, it, vi } from "vitest";
import type { BrowserBackend, SecretBrowserOps } from "../../browser/index.js";
import { evaluateMutationReason, InspectionRefused } from "../../browser/inspect-script.js";
import { handleEvaluate } from "./page.js";

// Firefox and WebKit only: Chromium refuses side effects itself (test/browser-inspect-script.test.ts).
describe("evaluate mutation guard", () => {
  it("allows page inspection", () => {
    expect(evaluateMutationReason("({ title: document.title, text: document.body.innerText })")).toBeNull();
    expect(evaluateMutationReason("[...document.querySelectorAll('input')].map(el => el.value.length)")).toBeNull();
  });

  it("blocks raw form and DOM actions", () => {
    const scripts = [
      "document.querySelector('button').click()",
      "input.value = 'wrong field'",
      "input.dispatchEvent(new Event('input'))",
      "Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set?.call(input, 'x')",
      "overlay.remove()",
      "node.style.display = 'none'",
    ];
    for (const script of scripts) expect(evaluateMutationReason(script)).toMatch(/inspection-only/);
  });
});

describe("the evaluate action", () => {
  const PAGE = "https://shop.example/cart";

  /** A page that only records the script it is handed, and the secret read before it. */
  function pageAt(url: string) {
    const inspect = vi.fn(async (_script: string) => "what the page returned");
    const evaluate = vi.fn();
    const heldSecrets = vi.fn(async () => []);
    const manager = { getCurrentUrl: () => url, inspect, evaluate } as unknown as BrowserBackend;
    const secretOps = { heldSecrets } as unknown as SecretBrowserOps;
    return { inspect, evaluate, heldSecrets, run: (args: Record<string, unknown>) => handleEvaluate(manager, args, secretOps) };
  }

  it("says why when the browser refuses a script that acts on the page", async () => {
    const page = pageAt(PAGE);
    page.inspect.mockRejectedValue(new InspectionRefused("evaluate is inspection-only"));
    const result = await page.run({ script: "document.querySelector('button').click()" });
    expect(result.isError).toBe(true);
    expect(result.content).toMatch(/inspection-only/);
  });

  it.each([
    "({ title: document.title, text: document.body.innerText })",
    "[...document.querySelectorAll('input')].map(el => el.value.length)",
    "document.querySelector('input').value",
    "document.querySelector('a').getAttribute('href')",
    "location.href",
  ])("runs a script that only reads, exactly as given: %s", async (script) => {
    const page = pageAt(PAGE);
    const result = await page.run({ script });
    expect(page.inspect.mock.calls).toEqual([[script]]);
    expect(page.evaluate).not.toHaveBeenCalled();
    expect(result.isError).toBeFalsy();
    expect(result.content).toBe("what the page returned");
  });

  it.each([{}, { script: "" }])("asks for the script when none is given: %j", async (args) => {
    const page = pageAt(PAGE);
    const result = await page.run(args);
    expect(page.inspect).not.toHaveBeenCalled();
    expect(result.isError).toBe(true);
    expect(result.content).toMatch(/'script' parameter is required/);
  });

  it("withholds a password manager's page even from a script that only reads", async () => {
    const page = pageAt("https://vault.bitwarden.com/");
    const result = await page.run({ script: "document.title" });
    expect(page.inspect).not.toHaveBeenCalled();
    expect(page.heldSecrets).not.toHaveBeenCalled();
    expect(result).toMatchObject({ isError: true, status: "blocked", metadata: { layer: "browser-sensitive-page" } });
    expect(result.content).toMatch(/SENSITIVE PAGE CONTENT WITHHELD/);
  });

  it("refuses a script that reads the page's cookies, and never runs it", async () => {
    const page = pageAt(PAGE);
    const result = await page.run({ script: "document.cookie" });
    expect(page.inspect).not.toHaveBeenCalled();
    expect(result.isError).toBe(true);
    expect(result.content).toMatch(/Reading page storage or cookies through evaluate\(\) is blocked/);
  });
});
