// After a turn that read a web page or a mail, a plan comes from the user's
// own message alone: the reply may be repeating what the page planted.
import { describe, expect, it, vi } from "vitest";
import { extractPlansWithLLM } from "../classifiers/plan-extract.js";
import { noticePlansInTurn, type NoticeDeps } from "./notice.js";

const now = () => new Date("2026-11-14T10:00:00");
const nfc = (s: string) => s.normalize("NFC");

/** The real extraction over a model that, like a real one, can only find a
 *  plan whose words are in the text it was handed; it quotes `evidence`. */
function setup(plan: { what: string; start: string; statedAs: string; evidence: string }) {
  const llm = vi.fn(async (_system: string, prompt: string) =>
    JSON.stringify({ plans: nfc(prompt).includes(nfc(plan.statedAs)) ? [{ what: plan.what, start: plan.start, evidence: plan.evidence }] : [] }));
  const extract = vi.fn<NonNullable<NoticeDeps["extract"]>>((input) => extractPlansWithLLM(input, { _llm: llm }));
  const record = vi.fn<NonNullable<NoticeDeps["record"]>>(async () => ({ recorded: null, clashes: [] }));
  return { llm, extract, record, deps: { now, extract, record } };
}

const ACME_REPLY = "I've put the call with Acme on Friday at 3pm.";
const acme = (evidence: string) => ({ what: "Call with Acme", start: "2026-11-20T15:00:00", statedAs: "call with Acme on Friday at 3pm", evidence });

describe("plans after a turn that read outside content", () => {
  it.each(["ok", "yes", "sounds good", "да"])("a plan only the reply states is not recorded on the user's %j", async (said) => {
    const t = setup(acme(said));
    await noticePlansInTurn({ userMessage: said, assistantResponse: ACME_REPLY, sessionId: "c", hasExternalTaint: true }, t.deps);
    expect(t.record).not.toHaveBeenCalled();
    expect(t.extract).toHaveBeenCalledWith({ userMessage: said, assistantResponse: "", now: now() });
    for (const [, prompt] of t.llm.mock.calls) expect(prompt).not.toContain("Acme");
  });

  it("a plan the user states is recorded", async () => {
    const said = "dinner with Greg tomorrow at 5";
    const t = setup({ what: "Dinner with Greg", start: "2026-11-15T17:00:00", statedAs: said, evidence: said });
    await noticePlansInTurn({ userMessage: said, assistantResponse: ACME_REPLY, sessionId: "c", hasExternalTaint: true }, t.deps);
    expect(t.record).toHaveBeenCalledTimes(1);
    expect(t.record).toHaveBeenCalledWith(expect.objectContaining({ title: "Dinner with Greg", start: "2026-11-15T17:00:00" }));
  });

  it.each([["NFD", "NFC"], ["NFC", "NFD"]])("a plan typed in %s and quoted in %s is recorded", async (typed, quoted) => {
    const words = "dinner with Zoé tomorrow at 5";
    const t = setup({ what: "Dinner with Zoé", start: "2026-11-15T17:00:00", statedAs: words, evidence: words.normalize(quoted) });
    await noticePlansInTurn({ userMessage: words.normalize(typed), assistantResponse: "Noted.", sessionId: "c", hasExternalTaint: true }, t.deps);
    expect(t.record).toHaveBeenCalledTimes(1);
  });

  it("a quote that is not in the user's message is dropped, whatever the extraction returns", async () => {
    const record = vi.fn<NonNullable<NoticeDeps["record"]>>(async () => ({ recorded: null, clashes: [] }));
    const extract = async () => [{ what: "Call", start: "2026-11-20T15:00:00", end: null, where: null, who: null, evidence: "Dinner at 5" }];
    await noticePlansInTurn({ userMessage: "dinner at 5", assistantResponse: "", sessionId: "c", hasExternalTaint: true }, { now, extract, record });
    expect(record).not.toHaveBeenCalled();
  });
});

describe("plans after a turn that read nothing outside", () => {
  it.each([false, undefined])("the reply is read too, and an ok to its plan records it (taint %s)", async (hasExternalTaint) => {
    const t = setup(acme("ok"));
    await noticePlansInTurn({ userMessage: "ok", assistantResponse: ACME_REPLY, sessionId: "c", hasExternalTaint }, t.deps);
    expect(t.extract).toHaveBeenCalledWith({ userMessage: "ok", assistantResponse: ACME_REPLY, now: now() });
    expect(t.record).toHaveBeenCalledTimes(1);
    expect(t.record).toHaveBeenCalledWith(expect.objectContaining({ title: "Call with Acme" }));
  });
});
