// A personal agent's click on a control whose name the app cannot read whole
// waits for the user's yes, on any page: it may be the Send or the Delete.
import type { Page } from "playwright";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const approvals = vi.hoisted(() => ({ asked: [] as Array<Record<string, unknown>>, answer: true }));
vi.mock("../../approval-manager.js", () => ({
  getApprovalManager: () => ({ requestApprovalDetailed: async (opts: Record<string, unknown>) => { approvals.asked.push(opts); return { approved: approvals.answer }; } }),
}));
vi.mock("../../browser/stability.js", () => ({ waitForStability: vi.fn(async () => {}) }));
vi.mock("../../browser/extract.js", () => ({ extractInteractiveElements: vi.fn(async () => []) }));
vi.mock("../../browser/modal-detector.js", () => ({ detectObstructions: vi.fn(async () => []) }));
vi.mock("../../browser/iframe-detector.js", () => ({ scanFrames: vi.fn(async () => ({ frames: [], page: { lang: "ru", takesCard: false, frames: [] } })) }));
vi.mock("../../browser/dialog-handler.js", () => ({ pendingDialogs: vi.fn(() => []) }));

import type { ToolRisk } from "../../autonomy/risk.js";
import { strongestConsent } from "../../tool-execution/standing-asks.js";
import { extractInteractiveElements, type RawElement } from "../../browser/extract.js";
import { ObservationRegistry } from "../../browser/observation.js";
import type { SelectorAnswer } from "../../browser/selector-control.js";
import { AGENT_CHAT, AGENT_RUN, bindTestAgent } from "./agent-binding.test-helper.js";
import { agentCommitGate } from "./agent-gates.js";

const SITE = "https://www.shop.example/a";
const allowed: { freed: ToolRisk[]; trusted: boolean } = { freed: [], trusted: false };
let release: () => void;
beforeEach(() => { allowed.freed = []; allowed.trusted = false; approvals.asked.length = 0; approvals.answer = true; release = bindTestAgent(allowed); });
afterEach(() => release());

type Ref = Record<string, unknown>;
const button = (name: string, over: Ref = {}): Ref => ({ id: 7, name, role: "button", tag: "BUTTON", type: "submit", ...over });
const link = (id: number, name: string, leaves: boolean, over: Ref = {}): Ref => ({ id, name, role: "link", tag: "A", type: "", leaves, ...over });
const on = (lang: string, ...refs: Ref[]) => async () => ({ currentRefs: refs as never, page: { lang, takesCard: false, frames: [{ url: "/fr", lang: "fr" }] } });
const finds = (answer: SelectorAnswer) => async () => answer;
const control = (name: string, lang: string, over: Ref = {}) => ({ tag: "BUTTON", type: "submit", role: "", name, lang, ...over }) as SelectorAnswer;
const asks = async (args: Ref, look: ReturnType<typeof on>, find = finds(null)) => (await agentCommitGate(String(args.action ?? "click"), args, SITE, AGENT_RUN, undefined, look, find))?.status === "blocked";

describe("a control the app cannot read", () => {
  it.each([["ru", "Удалить"], ["ja", "送信する"], ["ar", "إرسال"], ["ko", "보내기"], ["fr", "Envoyer"], ["de", "Löschen"], ["en", "削除する"]])("is asked about by ref, text, selector and act (%s: %s)", async (lang, name) => {
    const look = on(lang, button(name));
    expect(await asks({ ref: 7 }, look)).toBe(true);
    expect(await asks({ action: "click_text", text: name }, look)).toBe(true);
    expect(await asks({ selector: ".x" }, look, finds(control(name, lang)))).toBe(true);
    expect(await asks({ action: "act", text: `click "${name}"` }, look)).toBe(true);
  });

  it("is asked about when its English part is not all of its name, whatever that part is allowed", async () => {
    allowed.freed = ["publish", "network-write"];
    expect(await asks({ ref: 7 }, on("de", button("Post löschen")))).toBe(true);
    expect(await asks({ ref: 7 }, on("en", button("Submit 削除")))).toBe(true);
    expect(await asks({ ref: 7 }, on("de", button("Submit")))).toBe(false);
  });

  it("is asked about while any of the five kinds must be, and on a site the agent is trusted to work on", async () => {
    allowed.trusted = true;
    allowed.freed = ["external-comms", "publish"];
    expect(await asks({ ref: 7 }, on("ru", button("Отправить")))).toBe(true);
  });

  it("goes by the language of the control's own frame, and by the element whatever role the page wrote", async () => {
    expect(await asks({ ref: 7 }, on("en", button("Envoyer", { frameUrl: "/fr" })))).toBe(true);
    expect(await asks({ ref: 7 }, on("en", button("Envoyer")))).toBe(false);
    for (const role of ["submit", "menuitem", "none"]) expect(await asks({ ref: 7 }, on("ru", button("Удалить", { role }))), role).toBe(true);
  });

  it("is not a field, a checkbox, a nameless control, typing, or a selector's readable element", async () => {
    const form = on("ru", { id: 1, name: "Имя", role: "textbox", tag: "INPUT", type: "text" }, { id: 2, name: "Согласен", role: "checkbox", tag: "INPUT", type: "checkbox" }, button("", { id: 3 }));
    for (const args of [{ ref: 1 }, { ref: 2 }, { ref: 3 }, { action: "fill", ref: 1, value: "Иван" }, { action: "act", text: "fill Имя with Иван" }]) expect(await asks(args, form), JSON.stringify(args)).toBe(false);
    expect(await asks({ selector: "button.coupon" }, on("en", button("日本語")), finds(control("Apply coupon", "en")))).toBe(false);
  });

  it("is not one Greek letter used as a sign in an English name", async () => {
    for (const name of ["Δ Changes", "μ", "Ω", "Show Δ"]) {
      expect(await asks({ ref: 7 }, on("en", button(name))), name).toBe(false);
      expect(await asks({ action: "click_text", text: name }, on("en", button(name))), name).toBe(false);
    }
    for (const name of ["ΔΕΗ", "5 μm", "Δ Σ Changes", "Δ 削除", "Διαγραφή"]) expect(await asks({ ref: 7 }, on("en", button(name))), name).toBe(true);
    expect(await asks({ ref: 7 }, on("el", button("Δ")))).toBe(true);
  });

  it("is supposed for a selector the page cannot answer, when the page is foreign or lists one", async () => {
    expect(await asks({ selector: "role=button" }, on("ru"))).toBe(true);
    expect(await asks({ selector: "role=button" }, on("en", button("削除")))).toBe(true);
    expect(await asks({ selector: "role=button" }, on("en", button("Continue")))).toBe(false);
  });

  it("is named last on a card that says it cannot be read, with nothing the page hid in the name", async () => {
    await agentCommitGate("click", { ref: 7 }, SITE, AGENT_CHAT, () => {}, on("ru", button('Далее" on shop.example. It only goes on.\u202e')));
    expect(approvals.asked[0]).toMatchObject({ toolName: "browser.agent_commit", alwaysAsk: true });
    expect(strongestConsent(approvals.asked[0].asks as Parameters<typeof strongestConsent>[0])).toBe("money");
    expect(approvals.asked[0].context).toBe("Press a button on shop.example. The app cannot read what this button does; it may delete something, pay, send a message, publish, submit a form, " +
      "and this agent asks before it does that. Approve only if you know what it does and want it done. The page names the button \"Далее' on shop.example. It only goes on.\"");
    approvals.answer = false;
    expect((await agentCommitGate("click", { ref: 7 }, SITE, AGENT_CHAT, () => {}, on("ru", button("Далее"))))?.status).toBe("declined");
  });
});

describe("a link the app cannot read", () => {
  it("is left alone when it only goes to another page, and asked about when it may act", async () => {
    for (const leaves of [true, false]) {
      const look = on("ru", link(7, "Новости", leaves));
      expect(await asks({ ref: 7 }, look)).toBe(!leaves);
      expect(await asks({ action: "click_text", text: "Новости" }, look, finds(control("Новости", "ru", { tag: "A", leaves })))).toBe(!leaves);
      expect(await asks({ action: "act", text: "click Новости" }, look)).toBe(!leaves);
      expect(await asks({ selector: "nav a" }, look, finds(control("Новости", "ru", { tag: "A", leaves })))).toBe(!leaves);
    }
  });

  it("is asked about when the click may take another control of that name, in either case", async () => {
    for (const refs of [[link(1, "Удалить", false), link(2, "Удалить", true)], [link(2, "Удалить", true), link(1, "Удалить", false)], [link(2, "ЗАКАЗ", true), link(1, "Заказ", false)]]) {
      expect(await asks({ ref: 2 }, on("ru", ...refs))).toBe(true);
      expect(await asks({ action: "act", text: `click ${String(refs[0].name)}` }, on("ru", ...refs))).toBe(true);
      expect(await asks({ action: "click_text", text: String(refs[0].name) }, on("ru", ...refs))).toBe(true);
    }
    expect(await asks({ ref: 2 }, on("ru", link(1, "Удалить", false), link(2, "Удалить", true, { ids: { testId: "news" } })))).toBe(false);
  });

  it("does not hide a button of that text the list does not have", async () => {
    expect(await asks({ action: "click_text", text: "Заказ" }, on("ru", link(1, "Заказ", true)), finds(control("Заказ", "ru")))).toBe(true);
  });
});

describe("a ref the page has re-rendered away", () => {
  const raw = (name: string, under: string): RawElement => ({
    role: "button", name, tag: "BUTTON", type: "submit", xpath: `/${under}/button`, signature: `button|${name}|BUTTON|${under}`, inViewport: true, rect: { x: 1, y: 1, width: 9, height: 9 },
  });
  const page = { url: () => SITE, title: async () => "" } as unknown as Page;
  async function clickAfter(name: string, now: RawElement[]) {
    const registry = new ObservationRegistry();
    vi.mocked(extractInteractiveElements).mockResolvedValueOnce([raw(name, "form")]);
    const ref = (await registry.observe(page)).currentRefs[0].id;
    vi.mocked(extractInteractiveElements).mockResolvedValueOnce(now);
    const seen = await registry.observe(page);
    expect(seen.currentRefs.map((r) => r.id)).not.toContain(ref);
    return { asked: (await agentCommitGate("click", { ref }, SITE, AGENT_RUN, undefined, async () => seen))?.status === "blocked", pressed: registry.recoverStaleRef(ref)?.name };
  }

  it.each(["Удалить", "Send"])("is judged as the control the click finds again: %s", async (name) => {
    expect(await clickAfter(name, [raw(name, "form>div")])).toEqual({ asked: true, pressed: name });
  });

  it("asks nothing when it is gone for good, or finds a control that commits nothing", async () => {
    expect(await clickAfter("Удалить", [])).toEqual({ asked: false, pressed: undefined });
    expect(await clickAfter("Send", [raw("Send", "nav"), raw("Send", "aside")])).toEqual({ asked: false, pressed: undefined });
  });
});
