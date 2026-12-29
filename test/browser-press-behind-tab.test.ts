// A press on a page with other tabs in front of it. A real Chrome, which is
// what CI has, draws such a page about once a second; the Chromium Playwright
// brings along draws it as ever, so there this only shows that the press works.
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("../src/approval-manager.js", async () => (await import("./helpers/money-press-seam.js")).approvals());
vi.mock("../src/browser/index.js", async (original) => (await import("./helpers/money-press-seam.js")).backends(original));
vi.mock("../src/browser/bridge-client.js", async (original) => (await import("./helpers/money-press-seam.js")).bridge(original));
vi.mock("../src/browser/isolated-read.js", async (original) => (await import("./helpers/money-press-seam.js")).isolatedRead(original));
vi.mock("../src/browser/stability.js", async (original) => (await import("./helpers/money-press-seam.js")).stability(original));

import { BACKENDS, browser, CARD, labels, openPage, page, pressed, refOf, run, seam, serve, show, startSession } from "./helpers/money-press.js";

// Each wait takes seconds in a page drawn once a second.
vi.setConfig({ testTimeout: 30_000 });

afterAll(() => browser?.close());

describe.skipIf(!browser)("a page with another tab in front of it", () => {
  beforeAll(openPage);
  describe.each(BACKENDS)("%s", (_name, make) => {
    beforeEach(() => { startSession(make); });
    /** The page as `body`, behind tabs one of its own links opened. */
    const behind = async (body: string) => {
      // Chrome slows the page down from the second one on.
      for (let tab = 0; tab < 2; tab++) {
        await show(`<base target="_blank"><a href="https://other.test/">Mehr</a>`);
        await Promise.all([page.waitForEvent("popup"), run({ action: "click", selector: "a" })]);
      }
      serve(body);
      await page.goto("https://shop.test/step");
    };

    it.each(["selector", "ref"])("has its button pressed, once, by %s", async (by) => {
      await behind(`<button id="go">Weiter</button>`);
      await run({ action: "click", ...(by === "ref" ? { ref: await refOf("Weiter") } : { selector: "#go" }) });
      expect(await pressed()).toEqual(["go"]);
      expect(seam.asked).toEqual([]);
    });

    it("still asks before a press that can pay", async () => {
      await behind(`${CARD}<button id="go">Weiter</button>`);
      await run({ action: "click", selector: "#go" });
      expect(labels()).toEqual(["Weiter"]);
      expect(await pressed()).toEqual([]);
    });
  });
});
