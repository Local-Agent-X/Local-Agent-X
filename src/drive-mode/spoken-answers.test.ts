import fc from "fast-check";
import { describe, expect, it } from "vitest";
import { classifySpokenAnswer } from "../server/voice-spoken-approval.js";
import { spokenYes } from "./confirm.js";
import { STOP_WORDS } from "../memory/text-utils.js";
import { listedAnswer, plainWords, saidOutright, SPOKEN_ANSWERS } from "./spoken-answers.js";

const LANGUAGES = Object.entries(SPOKEN_ANSWERS);
const each = (kind: "yes" | "no" | "stop") => LANGUAGES.flatMap(([language, l]) => l[kind].map((said) => [language, said] as const));

/** What a speech engine may write for `said`, with no word changed. */
const written = (said: string): string[] => [
  said, `${said}.`, `${said}!`, ` ${said} `, `¡${said}!`, `${said}。`, `${said}！`, `${said}।`, `«${said}»`,
  said.toUpperCase(), said.replaceAll(",", ""), said.normalize("NFD"), `\ufeff${said}\u200b`, `\u200f${said}`,
];

describe("every entry, however it is written down", () => {
  it.each(each("yes"))("%s: %s is a yes in both places", (_language, said) => {
    for (const text of written(said)) {
      expect(classifySpokenAnswer(text), text).toBe("yes");
      expect(spokenYes(text), text).toBe(true);
    }
  });

  it.each([...each("no"), ...each("stop")])("%s: %s is a no", (_language, said) => {
    for (const text of written(said)) {
      expect(classifySpokenAnswer(text), text).toBe("no");
      expect(spokenYes(text), text).toBe(false);
    }
  });

  it("covers the eleven languages, each with all three answers", () => {
    expect(LANGUAGES.map(([language]) => language).sort()).toEqual(
      ["Arabic", "Chinese", "French", "German", "Hindi", "Italian", "Japanese", "Korean", "Portuguese", "Russian", "Spanish"]);
    for (const [language, l] of LANGUAGES) for (const kind of [l.yes, l.no, l.stop]) expect(kind.length, language).toBeGreaterThan(0);
  });
});

describe("near misses are not a yes", () => {
  it.each([
    ["Spanish", ["si", "¿sí?", "sí claro", "sí pero espera", "así", "vale", "claro", "de acuerdo", "sí 5"]],
    ["French", ["si", "oui ?", "oui mais", "ouïe", "d'accord", "oui non", "louis", "ouais"]],
    ["German", ["ja", "ja ja", "ja?", "ja aber", "ja nein", "jawohl nicht", "jahr"]],
    ["Portuguese", ["sim", "sim?", "sim mas", "assim", "já", "simples", "não sim"]],
    ["Italian", ["si", "sì?", "sì ma", "così", "va bene", "certo"]],
    ["Russian", ["да?", "да нет", "да но", "дай", "хорошо", "давай", "да, 5"]],
    ["Chinese", ["是", "是吗", "是不是", "不是", "好的?", "好", "不错", "可以吗", "好的但是", "确认一下", "確認"]],
    ["Japanese", ["はい?", "はいはい", "はいでも", "はいいえ", "結構です", "大丈夫です", "ええ", "うん", "お願いします", "灰"]],
    ["Korean", ["네?", "네네", "네 근데", "내", "네 아니요", "응", "그래"]],
    ["Arabic", ["نعم؟", "نعم لكن", "نِعَم", "نِعْمَ", "نعم لا", "أجل", "تمام"]],
    ["Hindi", ["हाँ?", "हाँ लेकिन", "हाँ नहीं", "ठीक है", "जी", "यहाँ", "हा", "हाँ जी", "हां जी"]],
    ["no language at all", ["", " ", "👍", "да 👎", "はい5", "は い え", "sí\u0301", "ne", "hai", "da", "ν\u03b1ι"]],
  ])("%s", (_language, said) => {
    for (const text of said) {
      expect(classifySpokenAnswer(text), text).not.toBe("yes");
      expect(spokenYes(text), text).toBe(false);
    }
  });

  it.each(["結構です", "大丈夫です", "不错", "да нет", "ja", "si"])("%s is not a no either: the user is asked again", (text) => {
    expect(classifySpokenAnswer(text)).toBe("unclear");
  });
});

describe("a listed word that trails off, or is asked", () => {
  const TRAILS = ["…", "...", "..", " …", "…»", "。。。", ",", "、", "،", "，", "﹐", "﹑", ":", "：", "-", "–", "—", " —", "－", "…\u200b", "…!"];
  const ASKS = ["?", "？", "؟", "﹖", "︖", "⸮", "‽", "?!", "? "];

  it.each([...each("yes"), ...each("no"), ...each("stop")])("%s: %s is unclear", (_language, said) => {
    for (const mark of [...TRAILS, ...ASKS]) {
      expect(listedAnswer(said + mark), said + mark).toBeNull();
      expect(spokenYes(said + mark), said + mark).toBe(false);
    }
  });

  it("a pause inside a whole entry is not trailing off", () => {
    expect(listedAnswer("да… пожалуйста")).toBe("yes");
    expect(listedAnswer("да, … но не сейчас")).toBeNull();
  });

  it("English keeps its yes", () => {
    for (const text of ["yes,", "yes…", "ok -", "yes?"]) {
      expect(classifySpokenAnswer(text), text).toBe("yes");
      expect(spokenYes(text), text).toBe(true);
    }
  });
});

describe("no yes is English", () => {
  const ASCII_YES = each("yes").map(([, said]) => plainWords(said)).filter((said) => /^[a-z ]+$/.test(said));
  /** English words, and names, that sound or look like a yes somewhere. */
  const ENGLISH = new Set([...STOP_WORDS, "sim", "si", "see", "sea", "we", "way", "da", "hi", "high", "hey", "ne", "nay", "ye", "ya", "yah", "yo",
    "vale", "clear", "claro", "certain", "good", "gut", "fine", "sure", "yes", "yeah", "ok", "okay", "confirm", "confirmed", "agreed", "right",
    "correct", "please", "go", "ahead", "do", "it", "send", "may", "pod", "favor", "per"]);

  it("none is made of English words alone", () => {
    expect(ASCII_YES.filter((said) => said.split(" ").every((word) => ENGLISH.has(word)))).toEqual([]);
  });

  it("the ones that are a single a-z word are these, each looked at", () => {
    expect([...new Set(ASCII_YES.filter((said) => !said.includes(" ")))].sort()).toEqual(["confermo", "confirmo", "jawohl", "oui"]);
  });
});

describe("no utterance is both", () => {
  it("no language's yes is a no or a stop in any other, accents dropped too", () => {
    const bare = (said: string): string => plainWords(said).normalize("NFD").replace(/\p{M}/gu, "");
    const no = new Set([...each("no"), ...each("stop")].map(([, said]) => bare(said)));
    expect(each("yes").filter(([, said]) => no.has(bare(said)))).toEqual([]);
  });

  const ENTRY = fc.constantFrom(...[...each("yes"), ...each("no"), ...each("stop")].map(([, said]) => said));
  const PIECE = fc.oneof(ENTRY, fc.constantFrom(" ", ", ", "。", "?", "ok", "no", "5", "👍", "but"), fc.string({ unit: "grapheme", maxLength: 3 }));

  it("the two readers never disagree, and only a whole entry counts", () => {
    const yes = new Set(each("yes").map(([, said]) => plainWords(said)));
    const no = new Set([...each("no"), ...each("stop")].map(([, said]) => plainWords(said)));
    fc.assert(fc.property(fc.array(PIECE, { minLength: 1, maxLength: 4 }), (pieces) => {
      const text = pieces.join("");
      const listed = listedAnswer(text);
      if (listed) expect(saidOutright(text)).toBe(true);
      if (listed === "yes") expect([yes.has(plainWords(text)), no.has(plainWords(text))]).toEqual([true, false]);
      if (listed === "no") expect(no.has(plainWords(text))).toBe(true);
      if (classifySpokenAnswer(text) === "no") expect(spokenYes(text)).toBe(false);
    }), { numRuns: 5000 });
  });

  it("a yes with any other word beside it is never a yes", () => {
    const YES = fc.constantFrom(...each("yes").map(([, said]) => said));
    fc.assert(fc.property(YES, fc.constantFrom("ok", "yes", "но", "但是", "لكن", "でも", "लेकिन", "pero", "mais", "aber", "5", "不"), fc.boolean(), (said, more, first) => {
      const text = first ? `${more} ${said}` : `${said} ${more}`;
      expect(classifySpokenAnswer(text)).not.toBe("yes");
      expect(spokenYes(text)).toBe(false);
    }), { numRuns: 2000 });
  });
});
