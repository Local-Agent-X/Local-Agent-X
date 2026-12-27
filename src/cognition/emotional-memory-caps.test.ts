import { describe, it, expect, beforeAll } from "vitest";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

// EmotionalMemory loads its history when it is imported, so the data dir points
// at a throwaway folder first and the module is loaded after.
let EmotionalMemory: typeof import("./emotional-memory.js").EmotionalMemory;

beforeAll(async () => {
  process.env.LAX_DATA_DIR = mkdtempSync(join(tmpdir(), "emotional-caps-"));
  ({ EmotionalMemory } = await import("./emotional-memory.js"));
});

const saysCaps = (text: string): boolean =>
  EmotionalMemory.detectEmotion(text).signals.includes("caps-usage");

/** The caps rule as it was when only a-z counted as letters. Frozen: never update it. */
function asciiOnlyRuleSaidCaps(text: string): boolean {
  if (text.length <= 10) return false;
  const letters = text.replace(/[^a-zA-Z]/g, "");
  if (letters.length <= 5) return false;
  return letters.replace(/[^A-Z]/g, "").length / letters.length > 0.4;
}

const CALM_WITH_ACRONYMS: Array<[string, string]> = [
  ["Russian", "Проверь, пожалуйста, как наш API возвращает JSON для мобильного приложения"],
  ["Hindi", "कृपया देखिए कि हमारा API मोबाइल ऐप के लिए JSON सही तरीके से लौटा रहा है या नहीं"],
  ["Arabic", "من فضلك تحقق من أن واجهة API تعيد ملف JSON بشكل صحيح لتطبيق الهاتف"],
  ["Korean", "모바일 앱에서 사용하는 API가 JSON 파일을 제대로 돌려주는지 확인해 주세요"],
  ["Chinese", "请帮我检查一下手机应用使用的API返回的JSON数据格式是否正确，然后告诉我结果"],
];

describe("a calm sentence in another script that names English acronyms", () => {
  it.each(CALM_WITH_ACRONYMS)("%s: is not read as shouting", (_script, text) => {
    const e = EmotionalMemory.detectEmotion(text);
    expect(e.signals).not.toContain("caps-usage");
    expect(e.primary).toBe("calm");
  });

  it.each(CALM_WITH_ACRONYMS)("%s: leaves no emotion on record", (script, text) => {
    EmotionalMemory.recordFrom(text, `calm-${script}`);
    expect(EmotionalMemory.getEmotionalHistory(`calm-${script}`)).toEqual([]);
  });
});

describe("the caps rule never reads shouting where it did not before", () => {
  const calm = { primary: "calm", confidence: 0.1, signals: [] };
  const angry = { primary: "angry", confidence: 0.25, signals: ["caps-usage"] };

  it.each([
    ["native Russian acronyms", "Как оплатить ЖКХ и НДФЛ?"],
    ["everyday Cherokee, whose letters are classed uppercase", "ᎣᏏᏲ, ᏙᎯᏧ? ᎣᏍᏓ ᏑᎾᎴᎢ"],
    ["fullwidth capitals", "这个ＡＰＩ和ＪＳＯＮ怎么用"],
    ["a short message with five ASCII capitals", "Это API и JS"],
  ])("stays calm: %s", (_name, text) => {
    expect(EmotionalMemory.detectEmotion(text)).toEqual(calm);
  });

  it.each([
    ["shouted English", "WHY IS THIS HAPPENING", angry],
    ["shouted English with !!!", "SHIP IT RIGHT NOW!!!", { primary: "excited", confidence: 0.33, signals: ["punctuation:!!!", "caps-usage"] }],
    ["a short message that is mostly acronyms", "Check API and JSON", angry],
    ["normal English", "Please open the settings page and check the port", calm],
    ["English with a few acronyms", "Please check that the API returns JSON over HTTP for the phone app", calm],
    ["exactly ten characters", "FIX IT NOW", calm],
    ["five letters", "A1 B2 C3 D4 E5", calm],
    ["six letters", "A1 B2 C3 D4 E5 F6", angry],
    ["exactly 40% capitals", "ABCD efg hij", calm],
    ["digits and punctuation only", "12345 + 67890 = 80235", calm],
  ])("plain ASCII scores as it always has: %s", (_name, text, expected) => {
    expect(EmotionalMemory.detectEmotion(text)).toEqual(expected);
  });

  it("holds over generated messages of mixed scripts, and plain ASCII ones agree exactly", () => {
    const ascii = ["ABCDEFGHIJKLMNOPQRSTUVWXYZ", "abcdefghijklmnopqrstuvwxyz", "0123456789 -,"];
    const others = ["АБВГДЖКЛНФабвгджклнф", "ΑΒΓΔΛΣΩαβγδλσω", "ᎣᏏᏲᏙᎯᏧᏍᏓᏑᎾᎴᎢ", "这个和怎么用检查数据", "ＡＰＩＪＳＯＮａｐｉ", "ÀÉÎÕÜÇàéîõüç"];
    let seed = 20261226;
    const below = (n: number): number => {
      seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
      return Math.floor((seed / 2 ** 32) * n);
    };

    const added: string[] = [];
    const asciiChanged: string[] = [];
    let kept = 0;
    let capitalsOnlyAmongAscii = 0;
    let fewAsciiButMostlyCapitals = 0;
    for (let i = 0; i < 6000; i++) {
      const pools = i % 4 === 0 ? ascii : [...ascii, others[below(others.length)], others[below(others.length)]];
      // One pool is favoured per message, so mostly-capitals messages turn up often.
      const favoured = pools[below(pools.length)];
      let text = "";
      for (let n = 6 + below(30); n > 0; n--) {
        const pool = below(2) ? favoured : pools[below(pools.length)];
        text += pool[below(pool.length)];
      }
      const before = asciiOnlyRuleSaidCaps(text);
      const now = saysCaps(text);
      if (now && !before) added.push(text);
      if (i % 4 === 0 && now !== before) asciiChanged.push(text);
      if (now && before) kept++;
      const capitals = text.replace(/[^A-Z]/g, "").length;
      const letters = text.match(/\p{L}/gu)?.length ?? 0;
      if (before && capitals / letters <= 0.4) capitalsOnlyAmongAscii++;
      if (text.length > 10 && text.replace(/[^a-zA-Z]/g, "").length <= 5 && letters > 5 && capitals / letters > 0.4) {
        fewAsciiButMostlyCapitals++;
      }
    }

    expect(added).toEqual([]);
    expect(asciiChanged).toEqual([]);
    // The sample reaches every side of the rule, so the two lists above mean something.
    expect(kept).toBeGreaterThan(100);
    expect(capitalsOnlyAmongAscii).toBeGreaterThan(100);
    expect(fewAsciiButMostlyCapitals).toBeGreaterThan(10);
  });
});
