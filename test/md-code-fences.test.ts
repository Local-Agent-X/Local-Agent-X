// @vitest-environment happy-dom
//
// A code block labelled `c++`, `c#` or `objective-c` drew as prose, and the prose
// after it drew as code: md() knew an opening fence only when its label was
// letters, digits and underscores, so the block's CLOSING fence was read as an
// opener and everything up to the next fence was swapped.
import { describe, it, expect, beforeAll } from "vitest";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";

const here = dirname(fileURLToPath(import.meta.url));
const pub = (file: string) => readFileSync(join(here, "../public", file), "utf8");
let md: (s: string) => string;
let knownToHighlighter: (name: string) => boolean;

beforeAll(() => {
  // shared-md.js asks the server for the agent origin at load; no answer here.
  md = new Function("fetch", `const AUTH_TOKEN = "";\n${pub("js/shared-escape.js")}\n${pub("js/shared-md.js")}\nreturn md;`)(() => new Promise(() => {})) as (s: string) => string;
  const hljs = new Function(`${pub("vendor/highlightjs/highlight.min.js")}\nreturn hljs;`)() as { getLanguage(name: string): unknown };
  knownToHighlighter = (name) => Boolean(hljs.getLanguage(name));
});

function draw(source: string): HTMLElement {
  const root = document.createElement("div");
  root.innerHTML = md(source);
  return root;
}
const texts = (root: HTMLElement, selector: string): string[] =>
  [...root.querySelectorAll(selector)].map((el) => el.textContent ?? "");
const codeOf = (root: HTMLElement) => texts(root, "pre code");
/** What is left of the page once its code blocks are taken out. */
function proseOf(root: HTMLElement): string {
  const rest = root.cloneNode(true) as HTMLElement;
  rest.querySelectorAll(".code-block-wrapper").forEach((block) => block.remove());
  return rest.textContent ?? "";
}

const CODE = "#include <vector>\nint *p = a*b;\n";

describe("md() opens a code block whatever its label", () => {
  it.each([
    ["c++", "c++", "language-cpp"],
    ["c#", "c#", "language-csharp"],
    ["objective-c", "objective-c", "language-objectivec"],
    ["shell-session", "shell-session", "language-shellsession"],
    ["f#", "f#", "language-fsharp"],
    ["asp.net", "asp.net", "language-aspnet"],
    ["js {1,3}", "js", "language-js"],
    ['python title="x.py"', "python", "language-python"],
    ["js ", "js", "language-js"],
    [" js", "js", "language-js"],
    [" ", "code", ""],
    ["c++\r", "c++", "language-cpp"],
  ])("%j", (label, badge, className) => {
    const root = draw(`Prose A\n\n\`\`\`${label}\n${CODE}\`\`\`\n\nProse B\n\n\`\`\`\nplain\n\`\`\`\n\nProse C`);
    expect(codeOf(root)).toEqual([CODE, "plain\n"]);
    expect(proseOf(root)).toBe("Prose AProse BProse C");
    expect(texts(root, ".code-lang")).toEqual([badge, "code"]);
    expect(root.querySelector("pre code")!.className).toBe(className);
  });

  it("the class names the language the way the highlighter does", () => {
    for (const label of ["c++", "C++", "c#", "objective-c", "shell-session"]) {
      const name = draw(`\`\`\`${label}\nx\n\`\`\``).querySelector("pre code")!.className.replace("language-", "");
      expect(knownToHighlighter(name), `${label} as ${name}`).toBe(true);
    }
  });

  it.each([
    '"><img src=x onerror=1>',
    '"><img/src=x/onerror=1>',
    'x" onmouseover="1',
    'x"onmouseover="1',
    "x'onmouseover='1",
    "<b>x</b>",
    "&quot;onmouseover=1",
    "x\x00PH0\x00",
  ])("a label of markup is text: %j", (label) => {
    const root = draw(`\`\`\`${label}\ncode\n\`\`\``);
    expect(codeOf(root)).toEqual(["code\n"]);
    expect(root.querySelector("img, b")).toBeNull();
    expect([...root.querySelectorAll("*")].map((el) => el.tagName)).toEqual(["P", "DIV", "DIV", "SPAN", "BUTTON", "PRE", "CODE"]);
    const code = root.querySelector("pre code")!;
    expect(code.getAttributeNames()).toEqual(["class"]);
    expect(code.className).toMatch(/^language-\w+$/);
    expect(root.querySelector(".code-lang")!.getAttributeNames()).toEqual(["class"]);
    expect(texts(root, ".code-lang")).toEqual([label.split(" ")[0].replace(/\x00/g, "\uFFFD")]);
  });
});

describe("md() closes a code block on a fence at least as long, alone on its line", () => {
  it("a four-backtick block holds a three-backtick one", () => {
    const inner = "```js\nlet a;\n```\n";
    const root = draw(`A\n\n\`\`\`\`md\n${inner}\`\`\`\`\n\nB`);
    expect(codeOf(root)).toEqual([inner]);
    expect(proseOf(root)).toBe("AB");
  });

  it("three backticks inside a line of code do not end it", () => {
    const code = "const fence = '```';\nnext();\n";
    const root = draw(`\`\`\`js\n${code}\`\`\`\n\nB`);
    expect(codeOf(root)).toEqual([code]);
    expect(proseOf(root)).toBe("B");
  });

  it("a longer closing fence, and one with spaces after it", () => {
    const root = draw("```c++\nx\n`````  \nB");
    expect(codeOf(root)).toEqual(["x\n"]);
    expect(proseOf(root).trim()).toBe("B");
  });

  it("a fence indented under a list item", () => {
    const root = draw("1. Run\n   ```c++\n   x\n   ```\n2. Done");
    expect(codeOf(root)).toEqual(["   x\n   "]);
    expect(texts(root, "li").join(" ")).toContain("Done");
  });

  it("a reply of many fences that never close is drawn promptly", () => {
    const started = performance.now();
    draw("```a b\n".repeat(3000));
    draw("```" + " ".repeat(50_000) + "`");
    draw("```" + "a".repeat(50_000) + "`");
    expect(performance.now() - started).toBeLessThan(5000);
  });
});

// Every expected string here is what md() drew before labels of any kind opened a block.
describe("md() draws every other fence as it did", () => {
  const block = (label: string, className: string, code: string) =>
    `<div class="code-block-wrapper"><div class="code-block-header"><span class="code-lang">${label}</span>` +
    `<button type="button" class="code-copy-btn" aria-label="Copy code">Copy</button></div>` +
    `<pre class="code-block"><code${className}>${code}</code></pre></div>`;

  it.each([
    ["no label", "A\n\n```\na < b\n```\n\nB", () => `<p>A</p><p></p>${block("code", "", "a &lt; b\n")}<p>B</p>`],
    ["a plain label", "```js\nlet a;\n```", () => `<p></p>${block("js", ' class="language-js"', "let a;\n")}`],
    ["a label in capitals", "```JS\nlet a;\n```", () => `<p></p>${block("JS", ' class="language-JS"', "let a;\n")}`],
    ["an empty block", "```\n```", () => `<p></p>${block("code", "", "")}`],
    ["a fence that opens after text on its line", "Run: ```js\nlet a;\n``` now", () => `<p>Run: </p>${block("js", ' class="language-js"', "let a;\n")} now`],
    ["a fence that closes after the last of its code", "```js\nlet a;```", () => `<p></p>${block("js", ' class="language-js"', "let a;")}`],
    ["an indented fence", "  ```js\n  let a;\n  ```", () => `<p>  </p>${block("js", ' class="language-js"', "  let a;\n  ")}`],
    ["inline code", "use `a*b` here", () => `<p>use <code class="inline-code">a*b</code> here</p>`],
    ["three backticks within a sentence", "wrap it in ``` marks\nand go", () => '<p>wrap it in ``` marks<br>and go</p>'],
    ["a pair of them within a sentence", "wrap ```x*y``` in\nmarks", () => '<p>wrap ``<code class="inline-code">x*y</code>`` in<br>marks</p>'],
    ["a block still arriving", "A\n\n```js\nlet a = 1;\nlet b", () => '<p>A</p><p>```js<br>let a = 1;<br>let b</p>'],
    ["a block still arriving, any label", "A\n\n```c++\nint a;\nint b", () => '<p>A</p><p>```c++<br>int a;<br>int b</p>'],
  ])("%s", (_name, source, expected) => {
    expect(md(source)).toBe(expected());
  });
});
