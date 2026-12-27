// Two plans at one time are the same plan when their titles have the same words,
// in any script. The titles go in through recordPlan, each from a chat of its
// own: the same chat and start is the same plan whatever its title says.
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { loadCalendar } from "./local-store.js";
import { planTitleWords, recordPlan } from "./plans.js";
import type { CalendarEvent } from "./types.js";

const prev = process.env.LAX_DATA_DIR;
let dir: string;
let chats = 0;
beforeEach(() => { dir = mkdtempSync(join(tmpdir(), "lax-plan-titles-")); process.env.LAX_DATA_DIR = dir; });
afterEach(() => {
  if (prev === undefined) delete process.env.LAX_DATA_DIR; else process.env.LAX_DATA_DIR = prev;
  rmSync(dir, { recursive: true, force: true });
});

const now = () => new Date("2026-11-14T10:00:00");
const START = "2026-11-14T17:00:00";

const record = (title: string, start = START, connected: CalendarEvent[] = []) =>
  recordPlan({ title, start, origin: { kind: "chat", ref: `chat-${++chats}` } }, {
    now,
    window: async () => ({ events: [...(await loadCalendar()).events.map((e) => ({ ...e, sourceId: "lax" })), ...connected], unreadable: [] }),
  });

const titles = async () => (await loadCalendar()).events.map((e) => e.title);

/** How titles were compared before every script was read. Frozen: do not update. */
const asciiNorm = (s: string) => s.toLowerCase().replace(/[^a-z0-9]+/g, " ").trim();

/** The same numbers in [0, 1) on every run. */
function seeded(seed: number): () => number {
  let state = seed;
  return () => {
    state = (state * 1103515245 + 12345) % 2147483648;
    return state / 2147483648;
  };
}

function titleOf(pieces: readonly string[], random: () => number): string {
  const length = 1 + Math.floor(random() * 5);
  return Array.from({ length }, () => pieces[Math.floor(random() * pieces.length)]).join("");
}

/** Record two titles at a time of their own, and say whether they were one plan. */
async function onePlan(a: string, b: string, slot: number): Promise<boolean> {
  const start = new Date(Date.parse(START) + slot * 24 * 60 * 60_000).toISOString();
  expect((await record(a, start)).recorded, JSON.stringify(a)).not.toBeNull();
  return (await record(b, start)).recorded === null;
}

describe("plans at the same time, by their titles", () => {
  it.each([
    ["Russian", "Ужин с Олегом", "Приём у врача"],
    ["Hindi", "राम के साथ खाना", "डॉक्टर से मुलाकात"],
    ["Chinese", "和小明吃饭", "看牙医"],
    ["Arabic", "عشاء مع سامي", "موعد الطبيب"],
    ["Japanese", "田中さんと夕食", "歯医者"],
    ["Korean", "민수와 저녁", "치과 예약"],
    ["mixed script", "Zoom с Олегом", "Zoom с Анной"],
  ])("records both of two different %s plans, and says they clash", async (_script, first, second) => {
    await record(first);
    const other = await record(second);
    expect(other.recorded?.title).toBe(second);
    expect(other.clashes.map((c) => c.title)).toEqual([first]);
    expect(await titles()).toEqual([first, second]);
  });

  it.each([
    ["Russian", "Ужин с Олегом", "ужин с Олегом!"],
    ["Hindi", "राम के साथ खाना", "राम के साथ खाना।"],
    ["Chinese", "和小明吃饭", "和小明吃饭。"],
    ["English", "Dinner with Greg", "dinner, with GREG!"],
    ["English with a hyphen", "Q3-review", "q3 review"],
    ["English with an apostrophe", "Don't forget: Sam's party", "don t forget sam s party"],
    ["English with an emoji", "Dinner with Greg", "\u{1F37D}\uFE0F Dinner with Greg"],
    ["English with an emoji on both", "\u2708\uFE0F Flight to Austin", "\u2708 Flight to Austin"],
    ["English with an emoji at the end", "Dinner with Greg \u2764\uFE0F", "Dinner with Greg"],
    ["English with an information sign", "\u2139\uFE0F Open house", "Open house"],
    ["English with a keycap", "1\uFE0F\u20E3 Dentist", "1 Dentist"],
    ["Russian with an emoji", "\u2764\uFE0F Ужин с Олегом", "Ужин с Олегом"],
    ["Chinese with a variation selector", "葛\uFE00城吃饭", "葛城吃饭"],
  ])("records a plan once, whatever its case, punctuation and emoji: %s", async (_script, first, again) => {
    await record(first);
    for (const title of [first, again]) expect(await record(title)).toEqual({ recorded: null, clashes: [] });
    expect(await titles()).toEqual([first]);
  });

  it("clashes with a different plan in a connected calendar, and not with the same one", async () => {
    const event = (title: string): CalendarEvent => ({ id: title, title, start: START, end: "2026-11-14T18:00:00", sourceId: "google:me" });
    const plan = await record("Ужин с Олегом", START, [event("Ужин с Олегом"), event("Приём у врача")]);
    expect(plan.clashes.map((c) => c.title)).toEqual(["Приём у врача"]);
  });

  it("does not clash with the same plan in a connected calendar that adds an emoji", async () => {
    const event: CalendarEvent = { id: "g", title: "\u{1F37D}\uFE0F Dinner with Greg", start: START, end: "2026-11-14T18:00:00", sourceId: "google:me" };
    const plan = await record("Dinner with Greg", START, [event]);
    expect(plan.recorded?.title).toBe("Dinner with Greg");
    expect(plan.clashes).toEqual([]);
  });

  it.each(["Йога", "치과 예약", "डॉक्टर क़लम", "歯医者で夕ご飯", "آخر موعد", "Café"])("records %s once, composed or decomposed", async (title) => {
    const [composed, decomposed] = [title.normalize("NFC"), title.normalize("NFD")];
    expect(planTitleWords(decomposed)).toBe(planTitleWords(composed));
    await record(composed);
    expect(await record(decomposed)).toEqual({ recorded: null, clashes: [] });
  });

  it("keeps two keycap numbers two words", async () => {
    await record("1\uFE0F\u20E32\uFE0F\u20E3 people for dinner");
    expect((await record("12 people for dinner")).recorded).not.toBeNull();
  });

  it("tells accented words apart by their accented letters", async () => {
    await record("Café");
    expect((await record("caf")).recorded).not.toBeNull();
    expect((await record("CAFÉ")).recorded).toBeNull();
  });
});

describe("titles compared before every script was read", () => {
  it("an ASCII title has the same words as before", () => {
    const ascii = Array.from({ length: 128 }, (_, code) => String.fromCharCode(code));
    for (const a of ascii) for (const b of ascii) {
      const title = `x${a}${b}Y7`;
      expect(planTitleWords(title), JSON.stringify(title)).toBe(asciiNorm(title));
    }
    const random = seeded(5);
    for (let i = 0; i < 5_000; i++) {
      const title = titleOf(ascii, random) + titleOf(ascii, random);
      expect(planTitleWords(title), JSON.stringify(title)).toBe(asciiNorm(title));
    }
  });

  it("an ASCII title with any emoji in it has the same words as before", () => {
    const emoji: string[] = [];
    for (let code = 128; code <= 0x10FFFF; code++) {
      const char = code >= 0xD800 && code <= 0xDFFF ? "" : String.fromCodePoint(code);
      if (/[\p{Emoji}\p{Emoji_Component}\p{Extended_Pictographic}\uFE00-\uFE0F]/u.test(char)) emoji.push(char);
    }
    expect(emoji.length).toBeGreaterThan(1_000);
    for (const char of emoji) for (const title of [`x${char}Y7`, `${char}\uFE0F Dinner`, `Dinner ${char}`, `7${char}\uFE0F8`]) {
      expect(planTitleWords(title), JSON.stringify(title)).toBe(asciiNorm(title));
    }
    const pieces = [
      "a", "B", "Dinner", "7", " ", "-", "'", "—", "…", "\u00A0", "™",
      "\u2764", "\u2764\uFE0F", "\u{1F37D}\uFE0F", "\u2708\uFE0E", "\uFE0F", "\u2139\uFE0F",
      "1\uFE0F\u20E3", "2\u20E3", "#\uFE0F\u20E3",
      "\u{1F468}\u200D\u{1F469}\u200D\u{1F467}", "\u2764\uFE0F\u200D\u{1F525}", "\u{1F3C3}\u200D\u2640\uFE0F",
      "\u{1F44B}\u{1F3FD}", "\u{1F1FA}\u{1F1F8}", "\u{1F3F4}\u{E0067}\u{E0062}\u{E007F}",
    ];
    const random = seeded(7);
    for (let i = 0; i < 20_000; i++) {
      const title = titleOf(pieces, random) + titleOf(pieces, random);
      expect(planTitleWords(title), JSON.stringify(title)).toBe(asciiNorm(title));
    }
  });

  it("two ASCII titles are one plan exactly when they were before", async () => {
    const random = seeded(11);
    const pieces = ["a", "A", "b", "7", " ", "_", "'", "-", "!"];
    const seen = { one: 0, two: 0 };
    for (let slot = 0; slot < 300; slot++) {
      const [a, b] = [titleOf(pieces, random), titleOf(pieces, random)];
      const same = await onePlan(a, b, slot);
      expect(same, JSON.stringify([a, b])).toBe(asciiNorm(a) === asciiNorm(b));
      seen[same ? "one" : "two"]++;
    }
    expect(Math.min(seen.one, seen.two)).toBeGreaterThan(10);
  }, 60_000);

  it("no two titles that were two plans are one now, in any script", async () => {
    const random = seeded(23);
    const pieces = ["a", "B", "é", "\u0301", "я", "Я", "मि", "药", "한", "5", "٥", " ", "-", "。"];
    const seen = { one: 0, two: 0 };
    for (let slot = 0; slot < 300; slot++) {
      const a = titleOf(pieces, random);
      const at = Math.floor(random() * a.length);
      const b = a.slice(0, at) + pieces[Math.floor(random() * pieces.length)] + a.slice(at + 1);
      const same = await onePlan(a, b, slot);
      if (same) expect(asciiNorm(a), JSON.stringify([a, b])).toBe(asciiNorm(b));
      seen[same ? "one" : "two"]++;
    }
    expect(Math.min(seen.one, seen.two)).toBeGreaterThan(10);
  }, 60_000);

  // Composed first: "Café" written both ways was two plans before, and is one on purpose.
  it("titles with the same words now had the same words before, emoji included", () => {
    const random = seeded(31);
    const pieces = [
      "a", "B", "é", "\u0301", "я", "Й", "मि", "药", "葛\uFE00", "한", "\u1112\u1161", "ب", "あ", "5", "٥", " ", "-", "。",
      "\uFE0F", "\u20E3", "\u2139", "1\uFE0F\u20E3", "\u2764\uFE0F", "\u200D", "\u{1F3FD}",
    ];
    let same = 0;
    for (let i = 0; i < 50_000; i++) {
      const parts = Array.from({ length: 1 + Math.floor(random() * 5) }, () => titleOf(pieces, random));
      const other = [...parts];
      other[Math.floor(random() * parts.length)] = titleOf(pieces, random);
      const [a, b] = [parts.join("").normalize("NFC"), other.join("").normalize("NFC")];
      if (a === b || planTitleWords(a) !== planTitleWords(b)) continue;
      same++;
      expect(asciiNorm(a), JSON.stringify([a, b])).toBe(asciiNorm(b));
    }
    expect(same).toBeGreaterThan(100);
  });
});
