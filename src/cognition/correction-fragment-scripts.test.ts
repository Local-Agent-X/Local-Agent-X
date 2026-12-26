/**
 * "not X, it's Y" is a correction only when X names something the agent said.
 * The words of X are read in every script. In a script written without spaces
 * a single character would be found in almost any message, so it doesn't count.
 */
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { CorrectionEvent, CorrectionLearner as Learner } from "./correction-learning.js";

let learner: Learner;
let looksLikeCorrection: (message: string) => boolean;
let dataDir: string;
let previousDataDir: string | undefined;

beforeAll(async () => {
  previousDataDir = process.env.LAX_DATA_DIR;
  dataDir = mkdtempSync(join(tmpdir(), "lax-correction-scripts-"));
  process.env.LAX_DATA_DIR = dataDir;
  const { CorrectionLearner } = await import("./correction-learning.js");
  learner = CorrectionLearner.getInstance();
  looksLikeCorrection = (message) => CorrectionLearner.looksLikeCorrection(message);
});

afterAll(() => {
  if (previousDataDir === undefined) delete process.env.LAX_DATA_DIR;
  else process.env.LAX_DATA_DIR = previousDataDir;
  rmSync(dataDir, { recursive: true, force: true });
});

const detect = (user: string, agent: string): CorrectionEvent | null => learner.detectCorrection(user, agent);

describe("a correction that names what the agent said in another script", () => {
  it.each([
    ["Russian", "Москва", "Питер", "Ваш рейс прилетает в город Москва в 9:40."],
    ["Hindi", "दिल्ली", "मुंबई", "आपकी बैठक दिल्ली में है।"],
    ["Arabic", "القاهرة", "الإسكندرية", "اجتماعك في القاهرة غدا."],
    ["Chinese", "北京", "上海", "会议在北京举行。"],
    ["Japanese", "東京", "大阪", "会議は東京で行われます。"],
    ["Japanese kana", "カメラ", "レンズ", "新しいカメラを注文しました。"],
    ["Korean", "부산", "서울", "회의는 부산에서 열립니다."],
  ])("is detected in %s", (_script, wrong, right, agent) => {
    const message = `not ${wrong}, it's ${right}`;
    expect(looksLikeCorrection(message)).toBe(true);
    expect(detect(message, agent)).toMatchObject({ wrongInfo: wrong, correctInfo: `it's ${right}`, confidence: 0.75 });
    expect(detect(`it was not ${wrong} but ${right}`, agent)).toMatchObject({ wrongInfo: wrong, correctInfo: right });
  });

  it("is detected whatever the case", () => {
    expect(detect("not МОСКВА, Питер", "Рейс в город Москва.")).toMatchObject({ wrongInfo: "МОСКВА", correctInfo: "Питер" });
  });
});

describe("prose in another script is not a correction", () => {
  it.each([
    ["a Russian hedge", "not уверен, давай проверим логи", "Парсер упал на десятой строке."],
    ["a Russian aside", "not сегодня, может быть завтра посмотрим", "Я закончил рефакторинг модуля."],
    ["a Chinese hedge", "not 确定, 我们先看看日志", "解析器在第十行失败了。"],
    ["a Chinese aside", "not 今天, 也许明天再看", "我已经完成了模块的重构。"],
    ["an English hedge before Russian", "not sure Москва, давай проверим", "Рейс в город Москва."],
    ["one Han character the agent's message holds", "not 不, 我们先看看日志", "这个模块不需要重构。"],
    ["one kana the agent's message holds", "not の, 明日見ましょう", "会議の資料を作りました。"],
    ["one Hangul syllable the agent's message holds", "not 이, 내일 봅시다", "이 모듈을 고쳤습니다."],
    ["one Han character outside the basic plane", "not 𠮷, 明日", "𠮷野家を予約しました。"],
    ["a two-letter Russian word", "not на, завтра посмотрим", "Файл на диске."],
    ["no agent message", "not Москва, Питер", ""],
  ])("%s", (_what, user, agent) => {
    expect(detect(user, agent)).toBeNull();
  });
});

// The contrast rules as they were when they read only a-z, 0-9, _ and -.
const STOPWORDS_BEFORE = new Set([
  "the", "a", "an", "that", "this", "these", "those", "it", "its", "is", "was",
  "are", "were", "be", "being", "been", "to", "of", "in", "on", "at", "for",
  "with", "and", "or", "but", "not", "you", "your", "i", "we", "they", "what",
  "which", "one", "thing",
]);
const HEDGE_BEFORE = /^(?:sure|certain|really|quite|exactly|necessarily|yet|only|just|ideal|great|good|bad)\b/i;

function detectedBefore(user: string, agentMsg: string): { wrongInfo: string; correctInfo: string } | null {
  for (const pattern of [/\bnot\s+(.+?)[,]\s*(?:but\s+)?(.+)/i, /\bnot\s+(.+?)\s+but\s+(.+)/i]) {
    const match = user.trim().match(pattern);
    if (!match) continue;
    const fragment = match[1].replace(/[.!]+$/, "").trim();
    if (HEDGE_BEFORE.test(fragment) || !agentMsg) continue;
    const agent = agentMsg.toLowerCase();
    const tokens = fragment.toLowerCase().split(/[^a-z0-9_-]+/).filter((t) => t.length >= 3 && !STOPWORDS_BEFORE.has(t));
    if (tokens.some((t) => agent.includes(t))) {
      return { wrongInfo: fragment, correctInfo: match[2].replace(/[.!]+$/, "").trim() };
    }
  }
  return null;
}

/** A repeatable sequence of numbers in [0, 1). */
function seeded(seed: number): () => number {
  let state = seed;
  return () => {
    state = (Math.imul(state, 1664525) + 1013904223) >>> 0;
    return state / 2 ** 32;
  };
}

const LATIN = [..."abcxyzABZ019__--  ./'\"!:@éñüçøßŁőÅİKſæ\u0301ʼªµ", "the", "that", "one", "sure", "port", "foo_bar", "e-mail"];
const OTHER = [..."жЯмосआमी한국東京のカー北ابت٣३𠮷", "Москва", "서울"];

function* fragments(alphabet: string[], count: number, seed: number): Generator<string> {
  const next = seeded(seed);
  for (let i = 0; i < count; i++) {
    yield Array.from({ length: 1 + Math.floor(next() * 9) }, () => alphabet[Math.floor(next() * alphabet.length)]).join("");
  }
}

/** Every stretch of a text: as the agent's message, each shows whether some word of it is looked for. */
const stretches = (text: string): string[] => {
  const all = new Set<string>();
  for (let from = 0; from < text.length; from++) for (let to = from + 1; to <= text.length; to++) all.add(text.slice(from, to));
  return [...all];
};

const outcome = (e: { wrongInfo: string; correctInfo: string } | null) => e && { wrongInfo: e.wrongInfo, correctInfo: e.correctInfo };

describe("what was detected before", () => {
  it("is exactly what is detected when the words are ASCII or accented Latin", () => {
    let detected = 0;
    for (const fragment of fragments(LATIN, 1500, 7)) {
      const user = `not ${fragment}, zz`;
      for (const agent of stretches(fragment)) {
        const before = detectedBefore(user, agent);
        if (before) detected++;
        const now = outcome(detect(user, agent));
        if (JSON.stringify(now) !== JSON.stringify(before)) expect(now, JSON.stringify({ user, agent })).toEqual(before);
      }
    }
    expect(detected).toBeGreaterThan(1000);
  });

  it("is still detected when the words mix scripts", () => {
    let detected = 0;
    for (const fragment of fragments([...LATIN, ...OTHER], 1500, 11)) {
      const user = `not ${fragment}, zz`;
      for (const agent of stretches(fragment)) {
        const before = detectedBefore(user, agent);
        if (!before) continue;
        detected++;
        const now = outcome(detect(user, agent));
        if (JSON.stringify(now) !== JSON.stringify(before)) expect(now, JSON.stringify({ user, agent })).toEqual(before);
      }
    }
    expect(detected).toBeGreaterThan(500);
  });

  it.each([
    ["an underscore stays inside a word", "not foo_bar, baz", "the bar failed", false],
    ["a hyphen stays inside a word", "not e-mail, a call", "I sent mail", false],
    ["the whole hyphenated word is found", "not e-mail, a call", "I sent an e-mail", true],
    ["two letters are too short", "not CI, prod", "CI is red", false],
    ["a stop word says nothing", "not that one, the other", "that one is done", false],
    ["an accented word is read by its unaccented stretches", "not señor, sir", "señor", false],
  ])("%s", (_what, user, agent, found) => {
    expect(detect(user, agent) !== null).toBe(found);
  });
});
