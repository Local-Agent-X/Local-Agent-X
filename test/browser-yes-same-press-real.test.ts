// What browser-yes-same-press.test.ts cannot show without a real browser: scripts
// of the page's own that meddle with how it is read, and frames.
import { afterAll, beforeAll, beforeEach, afterEach, describe, expect, it, vi } from "vitest";

vi.mock("../src/approval-manager.js", async () => (await import("./helpers/money-press-seam.js")).approvals());
vi.mock("../src/browser/index.js", async (original) => (await import("./helpers/money-press-seam.js")).backends(original));
vi.mock("../src/browser/bridge-client.js", async (original) => (await import("./helpers/money-press-seam.js")).bridge(original));
vi.mock("../src/browser/stability.js", async (original) => (await import("./helpers/money-press-seam.js")).stability(original));

import { AGENT_CHAT, bindTestAgent } from "../src/tools/browser-tools/agent-binding.test-helper.js";
import { createBrowserTools } from "../src/tools/browser-tools/index.js";
import { BACKENDS, browser, frames, openPage, page, refOf, run, seam, show, startSession } from "./helpers/money-press.js";

afterAll(() => browser?.close());

describe.skipIf(!browser)("what a yes covers on a real page", () => {
  beforeAll(openPage);
  describe.each(BACKENDS)("%s", (_name, make) => {
    let release: () => void;
    beforeEach(() => { startSession(make); release = bindTestAgent({ freed: [], trusted: false }); });
    afterEach(() => release());

    it("a page that changes how lists are written is one card, with the amount", async () => {
      await show(`<script>Array.prototype.toJSON = () => "x" + Math.random();</script><p>Total: $9.00</p><button id="go" onclick="document.title = 'went'">Pay now</button>`);
      seam.answer = async () => true;
      await createBrowserTools(() => AGENT_CHAT)[0].execute({ action: "click", selector: "#go", _sessionId: AGENT_CHAT, _onEvent: () => {} });
      expect(seam.asked).toHaveLength(1);
      expect(String(seam.asked[0].context)).toContain('"$9.00"');
      expect(await page.title()).toBe("went");
    });

    it("the same button in a frame that has gone to another page is a new card", async () => {
      const inside = `<body style="margin:0"><button id="in" style="width:200px;height:60px">Buy now</button>`;
      frames.set("https://shop.test/one", inside);
      frames.set("https://shop.test/two", inside);
      await show(`<iframe id="fr" src="https://shop.test/one" style="width:300px;height:80px"></iframe>`);
      const answers = [true, false];
      seam.answer = async () => {
        if (seam.asked.length === 1) { await page.evaluate(`new Promise((done) => { fr.onload = done; fr.contentWindow.location.replace("https://shop.test/two"); })`); }
        return answers.shift() ?? false;
      };
      await run({ action: "click", ref: await refOf("Buy now") });
      expect(seam.asked).toHaveLength(2);
    });
  });
});
