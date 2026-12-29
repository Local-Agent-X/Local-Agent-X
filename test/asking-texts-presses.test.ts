// What the settings and an agent's instructions say about pressing buttons on
// a web page, held to real presses: the browser tool, on a real page in a real
// headless Chromium. The owner's chat under every setting, and a personal agent
// with nothing ticked, each box ticked, one job's box, and a trusted site.
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("../src/approval-manager.js", async () => (await import("./helpers/money-press-seam.js")).approvals());
vi.mock("../src/browser/index.js", async (original) => (await import("./helpers/money-press-seam.js")).backends(original));
vi.mock("../src/browser/bridge-client.js", async (original) => (await import("./helpers/money-press-seam.js")).bridge(original));
vi.mock("../src/browser/stability.js", async (original) => (await import("./helpers/money-press-seam.js")).stability(original));

import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { askingTexts, runAskingText } from "../src/autonomy/asking-rules-text.js";
import { commandAnswer } from "../src/autonomy/agent-in-command.js";
import { acquireTurn, releaseTurn } from "../src/session/turn-lock.js";
import { OWNER_TURN, recordTurnStarter } from "../src/session/turn-starter.js";
import { strongestConsent } from "../src/tool-execution/standing-asks.js";
import { clearSessionProfile, setSessionProfile } from "../src/autonomy/profile-store.js";
import { PROFILE_NAMES } from "../src/autonomy/profiles.js";
import { FREEABLE_ACTIONS } from "../src/agents/types.js";
import { _setAgentBindingsForTest, createAgentBindingStore, setBoundAgentSource, type BoundAgentFreedoms } from "../src/session/agent-binding.js";
import { COMMIT_KINDS, PRESSED_UNASKED } from "../src/tools/browser-tools/commit-names.js";
import { ownerYes } from "../src/tool-execution/owner-yes.test-helper.js";
import { BACKENDS, browser, CARD, openPage, pressed, refOf, run, seam, session, show, startSession } from "./helpers/money-press.js";
import type { ToolRisk } from "../src/autonomy/risk.js";

afterAll(() => browser?.close());

const NAMES = COMMIT_KINDS.filter((kind) => kind.risk !== "money").flatMap((kind) => kind.called.map((name) => ({ name, risk: kind.risk })));
const FOREIGN = ["Senden", "Löschen", "保存"];
/** The one of them in letters the app can't read; the pages here declare no language. */
const UNREADABLE = "保存";
/** Press a button of this name; whether it was asked about, and went through. */
async function press(name: string, url = "https://notes.test/page", body = ""): Promise<"runs" | "asks"> {
  seam.asked.length = 0;
  seam.answer = async () => false;
  await show(`${body}<button>${name}</button>`, url);
  const result = await run({ action: "click", ref: await refOf(name) });
  const went = (await pressed()).length > 0;
  expect(went, `${name}: ${String(result.content).slice(0, 200)}`).toBe(seam.asked.length === 0);
  return went ? "runs" : "asks";
}

describe.skipIf(!browser)("a press on a web page", () => {
  beforeAll(openPage);
  beforeEach(() => { startSession(BACKENDS[0][1]); });

  describe.each([...PROFILE_NAMES])("in the owner's chat under %s", (name) => {
    const { status } = askingTexts().profiles[name];
    beforeEach(() => { setSessionProfile(session, name); });
    afterEach(() => { clearSessionProfile(session); });

    it("presses what the text says it presses, whatever it is called", async () => {
      const said = /presses buttons \(([^)]+)\) without asking/.exec(status)![1].split(", ");
      expect(said).toEqual(["Delete", "Send", "Post", "Submit", "Save"]);
      for (const button of [...said, "Delete account", "Merge pull request", ...FOREIGN]) expect(await press(button), button).toBe("runs");
    });

    it("fills in a form unasked, and asks at a payment step", async () => {
      await show('<input aria-label="City">');
      expect((await run({ action: "fill", ref: await refOf("City"), value: "Oslo" })).isError).toBeFalsy();
      expect(seam.asked).toEqual([]);
      expect(status).toContain("except a payment step");
      expect(await press("Weiter", "https://notes.test/pay", CARD)).toBe("asks");
    });

    it.each([
      ["a bank's or a payment company's page", "https://www.chase.com/transfer"],
      ["a password manager's", "https://vault.bitwarden.com/#/vault"],
      ["a server's or cloud account's admin page", "https://console.aws.amazon.com/iam/home"],
    ])("on %s asks as the text says", async (page, url) => {
      const pages = /on these pages: ([^.]+)\./.exec(status)![1].split("; ");
      expect(await press("Weiter", url)).toBe(pages.includes(page) ? "asks" : "runs");
    });
  });

  describe("by a personal agent", () => {
    let dir = "";
    let freed: Partial<BoundAgentFreedoms> = {};
    let trusted = false;
    const freedoms = (): BoundAgentFreedoms => ({ risks: [], firstContact: false, privateToPublic: false, ...freed });
    beforeEach(() => {
      dir = mkdtempSync(join(tmpdir(), "lax-asking-presses-"));
      freed = {}; trusted = false;
      const bindings = createAgentBindingStore(join(dir, "bindings.json"));
      bindings.set(session, "tpl-rita");
      _setAgentBindingsForTest(bindings);
      setBoundAgentSource({
        toolRefusal: () => undefined, secretRefusal: () => undefined, connectors: () => [], identity: () => undefined, label: () => undefined,
        freedoms, browser: () => ({ own: true, blockedSites: [] }), readOnlyTrusted: () => trusted,
      });
    });
    afterEach(() => { _setAgentBindingsForTest(null); setBoundAgentSource(null); rmSync(dir, { recursive: true, force: true }); });

    const { permissions, trusted: trust } = askingTexts().agent;
    /** Every name the texts give: held for the risks still asked, pressed for the rest. */
    async function heldTo(asks: (risk: ToolRisk) => boolean): Promise<void> {
      for (const { name, risk } of NAMES) expect(await press(name), name).toBe(asks(risk) ? "asks" : "runs");
    }
    const waitsFor = (name: string): boolean => new RegExp(`pressing [^;]*\\b${name}\\b[^;]* on a web page`).test(runAskingText(freedoms()).waits);

    it("with nothing ticked is held for each name its instructions give, and for no other", async () => {
      for (const { name } of NAMES) expect(waitsFor(name), name).toBe(true);
      await heldTo(() => true);
      const others = PRESSED_UNASKED.join(", ");
      for (const text of [permissions.intro, trust, runAskingText(freedoms()).waits]) expect(text).toContain(`called something else (${others}`);
      for (const name of [...PRESSED_UNASKED, "Archive", "Follow", "Merge pull request", ...FOREIGN.filter((one) => one !== UNREADABLE)]) expect(await press(name), name).toBe("runs");
      expect(permissions.intro).toContain("One it can't read, named in another alphabet or on a page that says it is in another language, asks before a click");
      expect(await press(UNREADABLE)).toBe("asks");
      expect(permissions.intro).toContain("unless it is a payment step");
      expect(await press(PRESSED_UNASKED[0], "https://notes.test/pay", CARD)).toBe("asks");
    });

    // The one set of freedoms a job's box and the agent's own both become.
    it.each([...FREEABLE_ACTIONS, "destructive"] as ToolRisk[])("with %s freed presses those names and no others", async (risk) => {
      freed = { risks: [risk] };
      const box = risk === "destructive" ? permissions.switches.delete : permissions.actions[risk as keyof typeof permissions.actions];
      for (const { name, risk: of } of NAMES) {
        expect(waitsFor(name), name).toBe(of !== risk);
        expect(new RegExp(`press [^;]*\\b${name}\\b[^;]* on a web page`).test(box), name).toBe(of === risk);
      }
      await heldTo((of) => of !== risk);
    });

    it("on a trusted site presses what the text says it presses there, and asks for the rest it names", async () => {
      trusted = true;
      const [does, keeps] = trust.split("Trust changes nothing else: ");
      for (const { name } of NAMES) {
        const free = does.includes(name);
        expect(keeps.split(" there ask unless")[0].includes(name), name).toBe(!free);
        expect(await press(name), name).toBe(free ? "runs" : "asks");
      }
      expect(await press("Weiter", "https://notes.test/pay", CARD)).toBe("asks");
    });

    it("in command presses every name, and asks at a payment step", async () => {
      freed = { inCommand: true };
      acquireTurn(session, new AbortController());
      recordTurnStarter(session, OWNER_TURN);
      // The card itself is played here; what the mode does with it is the real rule.
      const answered = () => commandAnswer(strongestConsent(seam.asked[0].asks as never), { sessionId: session, callContext: "local" });
      try {
        for (const { name } of NAMES) if (await press(name) === "asks") expect(answered(), name).toBe("run");
        expect(await press("Weiter", "https://notes.test/pay", CARD)).toBe("asks");
        expect(answered()).toBeNull();
      } finally { releaseTurn(session); }
    });

    it("the owner's yes presses the one it was for", async () => {
      await show("<button>Send</button>");
      await run({ action: "click", ref: await refOf("Send"), _callContext: "cron" });
      await run({ action: "click", ref: await refOf("Send"), _userGrant: ownerYes([{ kind: "profile", risk: "external-comms" }]) });
      expect(await pressed()).toEqual(["Send"]);
    });
  });
});
