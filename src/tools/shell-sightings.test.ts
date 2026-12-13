// What counts as "this session was shown this file": a result printed every
// line of it, under the file's own path. Text sitting in some other file's
// output never counts, and neither does a file that changed since.
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, posix } from "node:path";
import {
  MAX_SHOWN_FILES, _resetShownForTest, diskView, filesShownWhole, recordShown, shownAndUnchanged,
  type FileView,
} from "./shell-sightings.js";
import { importSectionPath } from "./read-imports.js";

beforeEach(() => _resetShownForTest());

const slashed = (p: string): string => p.replace(/\\/g, "/");

/** Files held in memory, with `/proj` as the folder commands start in. */
function files(tree: Record<string, string>): FileView & { set(path: string, text: string): void } {
  return {
    resolve: (written, base) => posix.resolve(slashed(base ?? "/proj"), slashed(written)),
    text: (path) => tree[slashed(path)] ?? null,
    entries: (dir) => {
      const lead = `${slashed(dir).replace(/\/$/, "")}/`;
      const names = new Map<string, boolean>();
      for (const p of Object.keys(tree)) {
        if (!p.startsWith(lead)) continue;
        const [name, ...deeper] = p.slice(lead.length).split("/");
        names.set(name, names.get(name) === true || deeper.length > 0);
      }
      return [...names].map(([name, folder]) => ({ name, folder }));
    },
    key: slashed,
    set: (path, text) => { tree[path] = text; },
  };
}

const shownPaths = (delivered: string, source: Parameters<typeof filesShownWhole>[1], view: FileView): string[] =>
  filesShownWhole(delivered, source, view).map((f) => slashed(f.path)).sort();

// The titles of this block are the ones the module's first tests carried, kept
// so each stays the same test; the behaviour they pin is unchanged.
describe("shellShowedContent", () => {
  it("finds a file's whole text inside a larger output, across line-ending styles", () => {
    const view = files({ "/proj/a.ts": "const a = 1;\nconst b = 2;\n" });
    recordShown("s", "=== a.ts\r\nconst a = 1;\r\nconst b = 2;\r\n=== b.ts\r\n", { command: "for f in $FILES; do echo \"=== $f\"; cat \"$f\"; done" }, view);
    expect(shownAndUnchanged("s", "/proj/a.ts", view)).toBe(true);
  });

  it("reads a whole file printed with line-end marks (cat -A) or line numbers (cat -n)", () => {
    const view = files({ "/proj/a.ts": "const a = 1;\n\tindented$;\n" });
    recordShown("s", "=== a.ts\nconst a = 1;$\n^Iindented$;$\n", { command: "for f in *.ts; do echo \"=== $f\"; cat -A \"$f\"; done" }, view);
    expect(shownAndUnchanged("s", "/proj/a.ts", view)).toBe(true);
    recordShown("t", "     1\tconst a = 1;\n     2\t\tindented$;\n", { command: "cat -n a.ts" }, view);
    expect(shownAndUnchanged("t", "/proj/a.ts", view)).toBe(true);
    recordShown("u", "     1\tconst a = 1;$\n", { command: "cat -A -n a.ts" }, view);
    expect(shownAndUnchanged("u", "/proj/a.ts", view)).toBe(false); // numbered, but only part of it
  });

  it("never credits a fragment, an empty file, or another session", () => {
    const view = files({ "/proj/a.ts": "const a = 1;\nconst b = 2;\n", "/proj/empty.ts": "", "/proj/b.ts": "const a = 1;\n" });
    recordShown("s", "const a = 1;\n", { command: "cat a.ts empty.ts b.ts" }, view);
    expect(shownAndUnchanged("s", "/proj/a.ts", view)).toBe(false);
    expect(shownAndUnchanged("s", "/proj/empty.ts", view)).toBe(false);
    expect(shownAndUnchanged("s", "/proj/b.ts", view)).toBe(true);
    expect(shownAndUnchanged("other", "/proj/b.ts", view)).toBe(false);
  });

  it("forgets the oldest outputs past its bound", () => {
    const tree: Record<string, string> = {};
    for (let i = 0; i < MAX_SHOWN_FILES + 10; i++) tree[`/proj/f${i}.txt`] = `filler ${i}\n`;
    const view = files(tree);
    for (let i = 0; i < MAX_SHOWN_FILES + 10; i++) recordShown("s", `filler ${i}\n`, { command: `cat f${i}.txt` }, view);
    expect(shownAndUnchanged("s", "/proj/f0.txt", view)).toBe(false);
    expect(shownAndUnchanged("s", `/proj/f${MAX_SHOWN_FILES + 9}.txt`, view)).toBe(true);
  });
});

describe("a shell command's output shows the files the command names or the output labels", () => {
  it("reads a path written out, a glob, and a path under the folder a cd moved to", () => {
    const view = files({ "/proj/src/a.ts": "export const a = 1;\n", "/proj/src/b.ts": "export const b = 2;\n", "/proj/src/.hidden.ts": "export const h = 3;\n", "/proj/README.md": "# readme\n" });
    expect(shownPaths("# readme\n", { command: "cat README.md" }, view)).toEqual(["/proj/README.md"]);
    const loop = "export const a = 1;\nexport const b = 2;\nexport const h = 3;\n";
    expect(shownPaths(loop, { command: "for f in src/*.ts; do cat \"$f\"; done" }, view)).toEqual(["/proj/src/a.ts", "/proj/src/b.ts"]);
    expect(shownPaths(loop, { command: "cd src && cat a.ts b.ts" }, view)).toEqual(["/proj/src/a.ts", "/proj/src/b.ts"]);
    expect(shownPaths(loop, { command: "cd /proj/src && cat *.ts" }, view)).toEqual(["/proj/src/a.ts", "/proj/src/b.ts"]);
  });

  it("reads a name pattern beside a folder the command names, the way find walks it", () => {
    const view = files({ "/proj/src/a.ts": "export const a = 1;\n", "/proj/src/deep/b.ts": "export const b = 2;\n", "/proj/src/node_modules/c.ts": "export const c = 3;\n", "/proj/other/d.ts": "export const d = 4;\n" });
    const out = "export const a = 1;\nexport const b = 2;\nexport const c = 3;\nexport const d = 4;\n";
    expect(shownPaths(out, { command: "find src -name '*.ts' -exec cat {} +" }, view)).toEqual(["/proj/src/a.ts", "/proj/src/deep/b.ts"]);
  });

  it("never credits a file the command did not name and the output did not label, whatever text the output holds", () => {
    const view = files({ "/proj/notes.txt": "release\n1.0.0\n", "/proj/version.txt": "1.0.0\n", "/proj/.nvmrc": "20\n" });
    expect(shownPaths("release\n1.0.0\n", { command: "cat notes.txt" }, view)).toEqual(["/proj/notes.txt"]);
    // Named, but its one line sits inside the print of the longer file.
    expect(shownPaths("release\n1.0.0\n", { command: "cat notes.txt; cat version.txt 2>/dev/null" }, view)).toEqual(["/proj/notes.txt"]);
    expect(shownPaths("20\n", { command: "node -p process.versions.node.split('.')[0]" }, view)).toEqual([]);
  });

  // Naming a file is not printing it.
  it("never credits a file the command names without giving it to a command that prints files", () => {
    const view = files({ "/proj/version.txt": "1.0.0\n", "/proj/.nvmrc": "20\n", "/proj/data.json": "{}\n" });
    expect(shownPaths("20\n.nvmrc\n", { command: "echo 20; ls .nvmrc" }, view)).toEqual([]);
    expect(shownPaths("release\n1.0.0\n", { command: "cat $NOTES; ls version.txt" }, view)).toEqual([]);
    expect(shownPaths("{}\n1 data.json\n", { command: "echo '{}' && wc -l data.json" }, view)).toEqual([]);
    expect(shownPaths("cat .nvmrc\n20\n", { command: "echo cat .nvmrc; echo 20" }, view)).toEqual([]);
    // Labelled by the output of a command that prints nothing from a file.
    expect(shownPaths(".nvmrc:\n20\n", { command: "echo .nvmrc:; echo 20" }, view)).toEqual([]);
    expect(shownPaths("20\n", { command: "cat .nvmrc" }, view)).toEqual(["/proj/.nvmrc"]);
    expect(shownPaths("20\n", { command: "ls | xargs cat .nvmrc" }, view)).toEqual(["/proj/.nvmrc"]);
  });

  it("reads a label only as a whole line with the whole file right under it", () => {
    const view = files({ "/proj/src/a.ts": "one\ntwo\n", "/proj/doc.md": "see src/a.ts\none\ntwo\n" });
    const loop = { command: "for f in $LIST; do echo \"=== $f\"; cat \"$f\"; done" };
    expect(shownPaths("=== src/a.ts\none\ntwo\n", loop, view)).toEqual(["/proj/src/a.ts"]);
    expect(shownPaths("==> src/a.ts <==\none\ntwo\n", { command: "head -n 500 $LIST" }, view)).toEqual(["/proj/src/a.ts"]);
    expect(shownPaths("=== src/a.ts\nzero\none\ntwo\n", loop, view)).toEqual([]);
    expect(shownPaths("=== src/a.ts\none\n", loop, view)).toEqual([]);
    // A path written inside a file the command printed is that file's text.
    expect(shownPaths("see src/a.ts\none\ntwo\n", { command: "cat doc.md" }, view)).toEqual(["/proj/doc.md"]);
  });

  it("does not take a line that ends in `$` for a marked line", () => {
    const view = files({ "/proj/a.txt": "price\n" });
    expect(shownPaths("price$\n", { command: "cat a.txt" }, view)).toEqual([]);
    expect(shownPaths("price$\n", { command: "cat -A a.txt" }, view)).toEqual(["/proj/a.txt"]);
  });
});

// One read of main.ts with include_imports once cleared writes to version.txt,
// .nvmrc, data.json and y/index.ts: each one's text appeared somewhere in the
// read's output (review of 2026-12-12).
describe("a read that appended its imports shows the files it printed, under their own headers", () => {
  const MAIN = "import { v } from \"./x/index.js\";\nexport const VERSION = \"1.0.0\";\nexport const NODE = 20;\nexport const DATA = {};\n1.0.0\n20\n{}\n";
  const tree = (): Record<string, string> => ({
    "/proj/main.ts": MAIN,
    "/proj/x/index.ts": "export const v = 1;\n",
    "/proj/y/index.ts": "export const v = 1;\n",
    "/proj/version.txt": "1.0.0\n",
    "/proj/.nvmrc": "20\n",
    "/proj/data.json": "{}\n",
  });
  const numbered = (text: string): string => text.split("\n").map((line, i) => `${i + 1}\t${line}`).join("\n");
  const delivered = `${numbered(MAIN)}\n\n=== imports (depth 1) ===\n\n--- import: /proj/x/index.ts ---\n${numbered("export const v = 1;\n")}`;

  it("credits the file read and the import printed whole, and no file whose text merely appears", () => {
    expect(shownPaths(delivered, { numbered: "/proj/main.ts" }, files(tree()))).toEqual(["/proj/main.ts", "/proj/x/index.ts"]);
  });

  it("does not credit an import it clipped, or one that changed since", () => {
    const view = files({ ...tree(), "/proj/x/index.ts": "export const v = 1;\nexport const w = 2;\n" });
    const clipped = delivered.replace("--- import: /proj/x/index.ts ---", "--- import: /proj/x/index.ts [lines 1-1 of 3] ---");
    expect(shownPaths(clipped, { numbered: "/proj/main.ts" }, view)).toEqual(["/proj/main.ts"]);
  });

  it("a file's own text cannot pass for a section header", () => {
    expect(importSectionPath("--- import: /proj/x/index.ts ---")).toBe("/proj/x/index.ts");
    expect(importSectionPath("--- import: /proj/x/index.ts [lines 1-400 of 600] ---")).toBe("/proj/x/index.ts");
    expect(importSectionPath("3\t--- import: /proj/y/index.ts ---")).toBeNull();
    const view = files({ "/proj/main.ts": "--- import: /proj/y/index.ts ---\nexport const v = 1;\n", "/proj/y/index.ts": "export const v = 1;\n" });
    const forged = "1\t--- import: /proj/y/index.ts ---\n2\texport const v = 1;\n3\t";
    expect(shownPaths(forged, { numbered: "/proj/main.ts" }, view)).toEqual(["/proj/main.ts"]);
  });
});

describe("a content search shows a file when it printed every line of it under that file's path", () => {
  it("credits a file printed first line to last, as matches and context", () => {
    const view = files({ "/proj/src/b.ts": "import { a } from \"./a.js\";\n\nexport const b = a - 1;\n", "/proj/src/c.ts": "other\nmore\n" });
    const out = "/proj/src/b.ts:1:import { a } from \"./a.js\";\n/proj/src/b.ts-2-\n/proj/src/b.ts:3:export const b = a - 1;\n--\n/proj/src/c.ts:1:other";
    expect(shownPaths(out, { located: ["/proj/src/b.ts", "/proj/src/c.ts"] }, view)).toEqual(["/proj/src/b.ts"]);
  });

  it("never credits a search that missed a line, numbered a line elsewhere, or printed a line that differs", () => {
    const view = files({ "/proj/b.ts": "first\nsecond\nthird\n" });
    const source = { located: ["/proj/b.ts"] };
    expect(shownPaths("/proj/b.ts:1:first\n/proj/b.ts-3-third", source, view)).toEqual([]);
    expect(shownPaths("/proj/b.ts:1:first\n/proj/b.ts-2-SECOND\n/proj/b.ts-3-third", source, view)).toEqual([]);
    expect(shownPaths("/proj/b.ts:2:first\n/proj/b.ts-3-second\n/proj/b.ts-4-third", source, view)).toEqual([]);
    expect(shownPaths("/proj/b.ts:1:first\n/proj/b.ts-2-second\n/proj/b.ts-3-third\n/proj/b.ts-4-fourth", source, view)).toEqual([]);
    expect(shownPaths("/proj/b.ts:1:first\n/proj/b.ts-2-second\n/proj/b.ts-3-third", source, view)).toEqual(["/proj/b.ts"]);
  });

  // `cfg-1-x.txt:1:a` reads as line 1 of `cfg-1-x.txt`, or as a context line
  // of a file named `cfg`. A search of the first once credited the second.
  it("never credits a file whose path is the start of the path that was searched", () => {
    const view = files({ "/proj/cfg-1-x.txt": "a\nb\n", "/proj/cfg": "x.txt-2-b\n" });
    const out = "/proj/cfg-1-x.txt:1:a\n/proj/cfg-1-x.txt-2-b";
    expect(shownPaths(out, { located: ["/proj/cfg-1-x.txt"] }, view)).toEqual(["/proj/cfg-1-x.txt"]);
    // Both printed: a line either could own is given to neither.
    expect(shownPaths(`${out}\n--\n/proj/cfg:1:x.txt-2-b`, { located: ["/proj/cfg-1-x.txt", "/proj/cfg"] }, view)).toEqual(["/proj/cfg"]);
  });

  it("never credits a file the tool did not say it printed, or text in another file's lines", () => {
    const view = files({ "/proj/package.json": "{\n  \"version\": \"1.0.0\",\n}\n", "/proj/version.txt": "1.0.0\n" });
    const out = "/proj/package.json:2:  \"version\": \"1.0.0\",\n/proj/version.txt:1:1.0.0";
    expect(shownPaths(out, { located: ["/proj/package.json"] }, view)).toEqual([]);
    expect(shownPaths(out, { located: ["/proj/package.json", "/proj/version.txt"] }, view)).toEqual(["/proj/version.txt"]);
  });

  it("a search aimed at one file counts when it printed the whole of it, and not otherwise", () => {
    const view = files({ "/proj/one.txt": "alpha\n12:30 beta\ngamma\n" });
    expect(shownPaths("1:alpha\n2-12:30 beta\n3-gamma", { lines: "/proj/one.txt" }, view)).toEqual(["/proj/one.txt"]);
    expect(shownPaths("1:alpha\n2-12:30 beta", { lines: "/proj/one.txt" }, view)).toEqual([]);
  });
});

describe("what was shown is the file as it was, and nothing less", () => {
  const whole = "/proj/s.txt:1:one\n/proj/s.txt-2-two";

  it("two results that each printed part of a file do not add up to the file", () => {
    const view = files({ "/proj/s.txt": "one\ntwo\n" });
    recordShown("s", "/proj/s.txt:1:one", { located: ["/proj/s.txt"] }, view);
    recordShown("s", "/proj/s.txt:2:two", { located: ["/proj/s.txt"] }, view);
    expect(shownAndUnchanged("s", "/proj/s.txt", view)).toBe(false);
    recordShown("s", whole, { located: ["/proj/s.txt"] }, view);
    expect(shownAndUnchanged("s", "/proj/s.txt", view)).toBe(true);
  });

  it.each([
    ["its last line was deleted", "one\n"],
    ["whitespace was added at its end", "one\ntwo\n  \n"],
    ["a space was added to its last line", "one\ntwo \n"],
    ["its line endings were rewritten as CRLF", "one\r\ntwo\r\n"],
    ["its final line break was removed", "one\ntwo"],
    ["a line was changed", "one\nTWO\n"],
  ])("refuses the file once %s", (_what, after) => {
    const view = files({ "/proj/s.txt": "one\ntwo\n" });
    recordShown("s", whole, { located: ["/proj/s.txt"] }, view);
    expect(shownAndUnchanged("s", "/proj/s.txt", view)).toBe(true);
    view.set("/proj/s.txt", after);
    expect(shownAndUnchanged("s", "/proj/s.txt", view)).toBe(false);
    // Shown again as it now is, it counts again.
    view.set("/proj/s.txt", "one\ntwo\n");
    expect(shownAndUnchanged("s", "/proj/s.txt", view)).toBe(true);
  });
});

describe("the files on disk", () => {
  let dir = "";
  beforeEach(() => { dir = mkdtempSync(join(tmpdir(), "lax-shown-")); });
  afterEach(() => rmSync(dir, { recursive: true, force: true }));

  it("a file that is not text is never one a print showed", () => {
    const view = diskView("s");
    writeFileSync(join(dir, "plain.txt"), "caf\u00e9\n", "utf-8");
    writeFileSync(join(dir, "bad-byte.txt"), Buffer.from([0x61, 0xff, 0x0a]));
    writeFileSync(join(dir, "nul.bin"), Buffer.from([0x61, 0x00, 0x62, 0x0a]));
    writeFileSync(join(dir, "wide.txt"), Buffer.from("\ufeffhi\n", "utf16le"));
    expect(view.text(join(dir, "plain.txt"))).toBe("caf\u00e9\n");
    expect(view.text(join(dir, "bad-byte.txt"))).toBeNull();
    expect(view.text(join(dir, "nul.bin"))).toBeNull();
    expect(view.text(join(dir, "wide.txt"))).toBeNull();
    expect(view.text(join(dir, "missing.txt"))).toBeNull();
    expect(view.text(dir)).toBeNull();
  });

  it("a shell print of a file under an absolute path is recorded against the disk", () => {
    const file = join(dir, "a.txt");
    writeFileSync(file, "one\ntwo\n", "utf-8");
    recordShown("disk", "one\ntwo\n", { command: `cat "${file}"` });
    expect(shownAndUnchanged("disk", file)).toBe(true);
    writeFileSync(file, "one\ntwo\nthree\n", "utf-8");
    expect(shownAndUnchanged("disk", file)).toBe(false);
  });
});
