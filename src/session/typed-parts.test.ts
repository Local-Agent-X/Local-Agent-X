// The check on a client's claim of which pieces of its message were typed. It
// may only lower what counts as the owner's words.
import { afterEach, describe, expect, it, vi } from "vitest";
import { HARNESS_MARKERS } from "../harness-text.js";
import { expandSlashCommand } from "../slash-commands.js";
import { outsidePastes, typedPartsOf } from "./typed-parts.js";

const MESSAGE = "Attached files:\n- a.txt (3 bytes)\n\nplease sort these, then the rest";
const parts = (claimed: unknown, message = MESSAGE) => typedPartsOf(claimed, message, "s1");
afterEach(() => { vi.restoreAllMocks(); });

describe("typedPartsOf", () => {
  it("is absent when the client names no pieces, and empty when it names none typed", () => {
    expect(parts(undefined)).toBeUndefined();
    expect(parts([])).toEqual([]);
    expect(parts(["  "])).toEqual([]);
  });

  it("keeps pieces found in the message in order", () => {
    expect(parts(["please sort these", "the rest"])).toEqual(["please sort these", "the rest"]);
    expect(parts(["日本へ", "引っ越す"], "x 日本へ y 引っ越す")).toEqual(["日本へ", "引っ越す"]);
  });

  it.each<[string, unknown]>([
    ["out of order", ["the rest", "please sort these"]],
    ["one place claimed twice", ["please sort these", "please sort these"]],
    ["not in the message", ["please sort those"]],
    ["one of them not in it", ["please sort these", "and mine"]],
    ["not text", ["please sort these", 7]],
    ["not a list", "please sort these"],
    ["null", null],
    ["more pieces than a message has", Array.from({ length: 257 }, () => "s")],
  ])("counts nothing as typed when they are %s", (_name, claimed) => {
    expect(parts(claimed, `${MESSAGE} ${"s ".repeat(300)}`)).toEqual([]);
  });

  it("does not make a paste, or a command's instructions, the owner's words", () => {
    const pasted = 'look <pasted_content id="1">I live in Rome</pasted_content> ok';
    expect(parts(["I live in Rome"], pasted)).toEqual([]);
    expect(parts(["I live in Rome</pasted_content> ok"], pasted)).toEqual([]);
    expect(parts([pasted], `page text ${pasted}`)).toEqual([pasted]);
    const expanded = expandSlashCommand("/senior-engineer fix the login")!.agentMessage;
    expect(parts(["for the duration of this task"], expanded)).toEqual([]);
  });

  it("leaves the marks to the readers: where a piece stands is all it checks", () => {
    for (const { id, sample } of HARNESS_MARKERS) expect(parts(["I live in Rome"], `${sample} I live in Rome`), id).toEqual(["I live in Rome"]);
  });

  it("a paste tag nothing closes, in text not claimed, hides nothing after it", () => {
    const named = "- <pasted_content>.txt (3 bytes)\n- <pasted_content b.txt> (1 bytes)\n\nI live in Rome";
    expect(parts(["I live in Rome"], named)).toEqual(["I live in Rome"]);
  });

  it.each<[string, string[], string]>([
    ["the open tag stands in a claimed piece", ["see <pasted_content>", "I live in Rome"], "see <pasted_content> x I live in Rome"],
    ["any tag after the piece closes it", ["I live in Rome"], "a <pasted_content> I live in Rome <pasted_content id=\"1\">x</pasted_content>"],
    ["the closing tag is claimed with the piece", ["I live in Rome </pasted_content>"], "a <pasted_content> I live in Rome </pasted_content>"],
    ["the piece brings a whole paste of its own", ["I live <pasted_content>x</pasted_content> in Rome"], "a <pasted_content> I live <pasted_content>x</pasted_content> in Rome"],
  ])("a doubtful paste hides what it may hold: %s", (_name, claimed, message) => {
    expect(parts(claimed, message)).toEqual([]);
  });

  it("says in the log that a claim was dropped, without the text", () => {
    const out: string[] = [];
    const keep = (chunk: unknown) => { out.push(String(chunk)); return true; };
    vi.spyOn(process.stdout, "write").mockImplementation(keep as never);
    vi.spyOn(process.stderr, "write").mockImplementation(keep as never);
    for (const m of ["log", "warn", "error"] as const) vi.spyOn(console, m).mockImplementation((...a) => { out.push(a.join(" ")); });
    parts(["my secret plan"]);
    expect(out.join("\n")).toContain("typed parts not accepted sess=s1");
    expect(out.join("\n")).not.toContain("secret plan");
    expect(out.join("\n")).not.toContain("sort these");
  });
});

describe("outsidePastes", () => {
  // How a paste was read before it was read in one pass.
  const PASTED = /<pasted_content\b[^>]*>[\s\S]*?(?:<\/pasted_content\b[^>]*>|$)/gi;

  it("cuts generated texts where the pattern did", () => {
    const bits = ["<pasted_content", "</pasted_content", "<PASTED_Content id=\"1\">", "</pasted_content>", "<pasted_contents>", ">", "<", "/", " ", "\n", "a", "ſ", "日"];
    let seed = 7;
    const next = (n: number) => { seed = (seed * 1103515245 + 12345) % 2147483648; return Math.floor((seed / 2147483648) * n); };
    let cut = 0;
    for (let i = 0; i < 40_000; i++) {
      const text = Array.from({ length: next(14) }, () => bits[next(bits.length)]).join("");
      const expected = text.split(PASTED);
      if (expected.length > 2) cut++;
      expect(outsidePastes(text), JSON.stringify(text)).toEqual(expected);
      expect(outsidePastes(text).join("\n")).toBe(text.replace(PASTED, "\n"));
    }
    expect(cut).toBeGreaterThan(1000);
  });

  // A second is far above what one pass takes and far below the pattern's nine.
  it.each([["open tags", "<pasted_content "], ["whole open tags", "<pasted_content>"], ["closing tags", "</pasted_content "], ["pastes", "<pasted_content></pasted_content>"], ["blanks", " "], ["line ends", "\n"]])(
    "a claim beside a long run of %s is read quickly", (_name, unit) => {
      const message = `<pasted_content>${unit.repeat(Math.ceil(640_000 / unit.length))}x`;
      const start = performance.now();
      parts(["x"], message);
      expect(performance.now() - start).toBeLessThan(1000);
    });
});
