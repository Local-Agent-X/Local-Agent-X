// When a chat exchange is sent to the model to look for plans. The list of time
// words is English, so it decides alone only for a message typed in ASCII; one
// holding any other letter goes to the model, whose answer is checked the same.
import fc from "fast-check";
import { describe, expect, it, vi } from "vitest";
import { extractPlansWithLLM, mentionsTime } from "./plan-extract.js";

const NOW = new Date(2026, 10, 14, 9, 0, 0);

/** A model that finds one plan, quoting `evidence`. */
const planner = (evidence: string, start = "2026-11-15T17:00:00") =>
  vi.fn(async () => JSON.stringify({ plans: [{ what: "Plan", start, end: null, where: null, who: null, evidence }] }));

async function run(userMessage: string, assistantResponse = "", evidence = userMessage) {
  const llm = planner(evidence);
  const plans = await extractPlansWithLLM({ userMessage, assistantResponse, now: NOW }, { _llm: llm });
  return { asked: llm.mock.calls.length, evidence: plans.map((p) => p.evidence) };
}

describe("a message with letters outside ASCII", () => {
  it.each([
    ["Russian", "Ужин с Гришей завтра в пять"],
    ["Chinese", "明天下午三点开会"],
    ["Spanish", "cena con Ana mañana por la tarde"],
    ["German", "Abendessen mit Jörg am Dienstag um fünf"],
    ["Hindi", "कल शाम पाँच बजे खाना"],
    ["Arabic", "عشاء مع علي غدا الساعة الخامسة"],
    ["Spanish with the accents as separate marks", "cena con Ana el miércoles".normalize("NFD")],
  ])("is read by the model: %s", async (_language, message) => {
    expect(mentionsTime(message)).toBe(false);
    expect(await run(message)).toEqual({ asked: 1, evidence: [message] });
  });

  it("is read by the model in English too, when one word has an accent", async () => {
    expect((await run("the café was nice")).asked).toBe(1);
    expect((await run("say thanks to José")).asked).toBe(1);
  });

  it("gives no plan the model did not quote, or gave no time for", async () => {
    const message = "Ужин с Гришей завтра в пять";
    expect(await run(message, "", "Обед с Гришей")).toEqual({ asked: 1, evidence: [] });
    const llm = planner(message, "завтра");
    expect(await extractPlansWithLLM({ userMessage: message, now: NOW }, { _llm: llm })).toEqual([]);
  });

  it("is still not read past the length limit", async () => {
    expect((await run("я".repeat(6001))).asked).toBe(0);
  });

  it("matches a quote whose accents are composed the other way, and no looser", async () => {
    const message = "cena con Ana el miércoles";
    expect((await run(message.normalize("NFD"), "", message.normalize("NFC"))).evidence).toHaveLength(1);
    expect((await run(message.normalize("NFC"), "", message.normalize("NFD"))).evidence).toHaveLength(1);
    expect((await run(message, "", "cena con Ana el miercoles")).evidence).toEqual([]);
  });
});

describe("what still costs no model call", () => {
  it.each([
    ["emoji", "thanks 🎉👍🏽❤️ 1️⃣"],
    ["curly quotes, dashes and an ellipsis", "it’s “fine” — thanks…"],
    ["symbols and currency", "€20 ± 5° ™ → ok"],
  ])("%s", async (_what, message) => {
    expect((await run(message)).asked).toBe(0);
  });

  it("a reply with an accented letter, when the user's own message is ASCII", async () => {
    expect((await run("thanks", "That was a naïve approach.")).asked).toBe(0);
  });

  it("another language typed in ASCII with no English time word (not found yet)", async () => {
    expect((await run("cena con Ana el martes")).asked).toBe(0);
    expect((await run("Abendessen am Dienstag")).asked).toBe(0);
  });
});

describe("an exchange whose user message is ASCII", () => {
  // The gate as it was before letters outside ASCII were let through. Do not update.
  const FROZEN = /\b(\d{1,2}(:\d{2})?\s?(am|pm|a\.m\.|p\.m\.)|\d{1,2}:\d{2}|noon|midnight|tonight|tomorrow|today|this (morning|afternoon|evening|weekend)|next (week|monday|tuesday|wednesday|thursday|friday|saturday|sunday)|monday|tuesday|wednesday|thursday|friday|saturday|sunday|jan(uary)?|feb(ruary)?|mar(ch)?|apr(il)?|may|jun(e)?|jul(y)?|aug(ust)?|sep(tember)?|oct(ober)?|nov(ember)?|dec(ember)?)\b/i;

  const piece = fc.oneof(
    fc.constantFrom("tomorrow", "Friday", "5pm", "17:00", "at 5", "next week", "this evening", "MAY", "maybe", "noon", "march", "dinner", "with Greg", "today's", "10 a.m.", "cena", "martes"),
    fc.string({ unit: "binary-ascii", maxLength: 12 }),
  );
  const text = fc.array(piece, { maxLength: 6 }).chain((parts) => fc.constantFrom(" ", "", "\n", ", ").map((by) => parts.join(by)));

  it("is sent to the model exactly when it was before", async () => {
    const seen = { asked: 0, not: 0 };
    await fc.assert(fc.asyncProperty(text, fc.oneof(text, fc.string({ unit: "grapheme" })), async (user, reply) => {
      const exchange = [user, reply].join("\n").trim();
      const before = exchange.length > 0 && FROZEN.test(exchange);
      seen[before ? "asked" : "not"]++;
      expect((await run(user, reply, "x")).asked).toBe(before ? 1 : 0);
    }), { numRuns: 1000 });
    expect(seen.asked).toBeGreaterThan(50);
    expect(seen.not).toBeGreaterThan(50);
  });
});
