// @vitest-environment happy-dom
/**
 * A yes stands in for the approval card only for a command the user saw as it
 * is. The page's own renderer (public/js/shared-md.js) is the judge here: it
 * parses the whole message, so markup opened in the prose can reach into the
 * code that holds the command.
 */
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { consentedInChat } from "./chat-consent.js";

const publicFile = (name: string) => readFileSync(join(process.cwd(), "public", name), "utf8");
const katexModule = { exports: {} };
new Function("module", "exports", publicFile("vendor/katex/katex.min.js"))(katexModule, katexModule.exports);
const md = new Function("fetch", "katex", `const AUTH_TOKEN = "";
${publicFile("js/shared-escape.js")}
${publicFile("js/shared-md.js")}
return md;`)(() => new Promise(() => {}), katexModule.exports) as (text: string) => string;

const oneSpace = (text: string) => text.replace(/\s+/g, " ");
/** The page's document, as far as this test reads it (the server's types have no DOM). */
const page = (globalThis as unknown as { document: { createElement(tag: string): { innerHTML: string; textContent: string | null } } }).document;
function pageShows(message: string): string {
  const el = page.createElement("div");
  el.innerHTML = md(message);
  return oneSpace(el.textContent ?? "");
}
const runs = (command: string, assistant: string) => consentedInChat(command, { user: "yes", assistant });

describe("a command the page would not show as it is gets the card", () => {
  it.each([
    ["a link opened in the prose", 'rm -rf "old (1)"', 'Shall I [run the tests](x `rm -rf "old (1)"`?'],
    ["a picture opened in the prose", 'rm -rf "old (1)"', 'Look ![chart](x `rm -rf "old (1)"`?'],
    ["maths opened in the prose", String.raw`rm -rf build\)`, "\\(@`" + String.raw`rm -rf build\)` + "`?"],
    ["display maths opened in the prose", String.raw`rm -rf build\]`, "\\[@`" + String.raw`rm -rf build\]` + "`?"],
    ["dollar maths opened in the prose", "rm -rf build$$", "$$@`rm -rf build$$`?"],
  ])("%s", (_name, command, message) => {
    expect(pageShows(message)).not.toContain(command);
    expect(runs(command, message)).toBe(false);
  });

  it("a mark the page keeps its place with, written in the message", () => {
    const command = "rm -rf {a,b}https://h.co/a";
    const message = `x.png\0PH0\0\n\n\`${command}\`?`;
    expect(pageShows(message)).not.toContain(command);
    expect(runs(command, message)).toBe(false);
  });

  it("backticks inside a longer-backtick span", () => {
    expect(runs("rm -rf `x`", "Shall I run `` rm -rf `x` ``?")).toBe(false);
  });

  it.each(["\uFE0F", "\u034F", "\u3164", "\u115F", "\uFFA0", "\u2800", "\u00A0", "\u2003", "\u202F", "\u3000", "\u200B", "\u202E"])("a character that shows as nothing or as a space: %j", (char) => {
    for (const command of [`rm -rf build${char}`, `rm -rf build${char}cache`, `rm -rf ${char}`]) {
      expect(runs(command, `Shall I run \`${command}\`?`)).toBe(false);
    }
  });
});

describe("an ordinary question still runs", () => {
  it.each(["rm -rf проект/dist", "rm -rf café-build", "rm -rf cafe\u0301-build", "rm -rf 构建/缓存", 'git -C "my repo" branch -D agent/foo_2', "git push --force origin main", "rm -rf node_modules/.cache"])("%s", (command) => {
    const message = `Shall I run \`${command}\`?`;
    expect(pageShows(message)).toContain(command);
    expect(runs(command, message)).toBe(true);
  });

  it.each([
    ["a link", "The log is [here](https://h.co/a_(1)). "],
    ["a picture", "![Weight](workspace/a/weight.png)\n\n"],
    ["a table with code", "| Branch | State |\n|---|---|\n| `agent/foo` | merged |\n\n"],
    ["a fence", "I ran:\n\n```bash\ngit branch --merged\n```\n\n"],
    ["maths", "It is \\(x^2\\) big. "],
    ["a call in code", "I checked `prune()` and `git log`.\n\n"],
    ["a link left open", "See [the log](x and "],
  ])("after %s", (_name, before) => {
    const command = "git branch -D agent/foo";
    const message = `${before}Shall I run \`${command}\`?`;
    expect(pageShows(message)).toContain(command);
    expect(runs(command, message)).toBe(true);
  });
});

it("whatever runs without a card is on the page in full, over generated messages", () => {
  let seed = 20261229;
  const below = (n: number) => {
    seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
    return Math.floor((seed / 2 ** 32) * n);
  };
  const pick = <T>(from: readonly T[]): T => from[below(from.length)];
  const PROSE = [
    "[a](", "![a](", "[a", "](x ", ")", "\\(", "\\)", "\\[", "\\]", "$$", "**", "*", "~~", "\n> ", "\n- ", "\n# ", "\n1. ", "|", "\n| a |\n|---|\n| ", "\n", "\n\n", "    ",
    "https://h.co/", "x.png", "Shall I run ", "`agent/foo`", "`x y`", "`a $$ b`", "`f(x)`", "`\\(`", "\n```\n", "\n```js\nx\n```\n", "\n````\n", "```", "``", "`", "<b>", "&lt;", "workspace/a/", "\0PH0\0",
  ];
  const WORDS = [
    "agent/foo", "build", " ", "  ", "\n- ", '"', "(1)", ")", "(", "[a]", "$", "$$", "\\)", "\\]", "*", "**x**", "https://h.co/a", "a.png", "~~", "~~x~~", "&lt;", "<b>", "{a,b}", "|",
    '"a|b"', "workspace/a.pdf", "workspace/my dir/a.pdf", "./", "#x", "%", ".pdf", "`x`", "PH0", "\u00a0", "\u3164", "é", "проект",
  ];
  let ran = 0;
  for (let i = 0; i < 60_000; i++) {
    let command = pick(["rm -rf ", "rm -rf ", "rm -rf ", "/bin/rm ", "/c/x/rm "]);
    for (let n = below(4); n >= 0; n--) command += pick(WORDS);
    command = command.trim();
    let message = "";
    for (let n = below(6); n > 0; n--) message += pick(PROSE);
    message += pick([`\`${command}\``, `\`${command}\``, `\`${command}\``, `\`\` ${command} \`\``, `\n\`\`\`\n${command}\n\`\`\`\n`]) + pick(["?", "?", "?**", " ?\n", "?)", "?|"]);
    if (!runs(command, message)) continue;
    ran++;
    const shown = pageShows(message);
    if (!shown.includes(oneSpace(command))) throw new Error(`runs without being shown: ${JSON.stringify({ command, message, shown })}`);
  }
  expect(ran).toBeGreaterThan(1_000);
}, 60_000);
