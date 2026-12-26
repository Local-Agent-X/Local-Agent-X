// A chat exports as a file named after its title. The name keeps the letters,
// marks and digits of every script; anything else, a path separator or an
// invisible direction control included, becomes an underscore.
import { describe, expect, it } from "vitest";
import { readFileSync } from "node:fs";
import { join } from "node:path";

const source = readFileSync(join(process.cwd(), "public/js/app-sidebar-actions.js"), "utf8");

/** The name the real exportChat gives the download of a chat with this title. */
async function exportedName(title: string): Promise<string> {
  const link = { href: "", download: "", clicks: 0, click() { this.clicks++; } };
  const exportChat = new Function("chats", "document", "URL", `${source}\nreturn exportChat;`)(
    [{ id: "c1", title, messages: [] }],
    { createElement: () => link },
    { createObjectURL: () => "blob:x", revokeObjectURL: () => {} },
  );
  await exportChat("c1", { stopPropagation() {} });
  expect(link.clicks).toBe(1);
  return link.download;
}

const char = (code: number) => String.fromCodePoint(code);
const label = (code: number) => `U+${code.toString(16).toUpperCase().padStart(4, "0")}`;

describe("the file name of an exported chat", () => {
  it.each([
    ["Russian", "План на неделю", "План_на_неделю.md"],
    ["Chinese", "周末计划 2026", "周末计划_2026.md"],
    ["Japanese", "東京の旅行プラン", "東京の旅行プラン.md"],
    ["Korean", "주말 계획", "주말_계획.md"],
    ["Arabic", "خطة الأسبوع ١٢", "خطة_الأسبوع_١٢.md"],
    ["Hindi, vowel signs included", "हिन्दी में योजना", "हिन्दी_में_योजना.md"],
    ["accented Latin", "Café à Zürich", "Café_à_Zürich.md"],
    ["a letter outside the basic plane", `${char(0x20bb7)}野家`, `${char(0x20bb7)}野家.md`],
  ])("keeps the letters of a title in %s", async (_script, title, name) => {
    expect(await exportedName(title)).toBe(name);
  });

  it.each([
    ["Weekly Plan", "Weekly_Plan.md"],
    ["Fix bug #42 (urgent!)", "Fix_bug__42__urgent__.md"],
    ["a  b--c__d", "a__b__c__d.md"],
    ["  README.md. ", "__README_md__.md"],
    ["../../etc/passwd", "______etc_passwd.md"],
    ["", "chat.md"],
    ["x".repeat(300), `${"x".repeat(300)}.md`],
  ])("names the ASCII title %j as it always has", async (title, name) => {
    expect(await exportedName(title)).toBe(name);
  });

  it("turns every ASCII character but letters and digits into one underscore", async () => {
    for (let code = 0; code < 128; code++) {
      const c = char(code);
      const kept = /[a-zA-Z0-9]/.test(c) ? c : "_";
      expect(await exportedName(`a${c}`), label(code)).toBe(`a${kept}.md`);
    }
  });

  it("turns control, direction-changing and zero-width characters into underscores", async () => {
    const codes = [
      0x80, 0x85, 0x9f, 0x061c, 0x200b, 0x200c, 0x200d, 0x200e, 0x200f, 0x2028, 0x2029,
      0x202a, 0x202b, 0x202c, 0x202d, 0x202e, 0x2060, 0x2066, 0x2067, 0x2068, 0x2069, 0xfeff,
    ];
    for (const code of codes) {
      expect(await exportedName(`a${char(code)}dm`), label(code)).toBe("a_dm.md");
    }
  });

  it("turns look-alikes of a path separator or dot into underscores", async () => {
    expect(await exportedName("a\uFF0Fb\uFF3Cc\u2215d\uFF0Ee")).toBe("a_b_c_d_e.md");
  });
});
