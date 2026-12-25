// What reaches the model of a dotenv file, whichever channel printed it: a
// page of the file, a search over it, a command that read it. Before
// 2026-12-25 only the first line of a value was masked.
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { dotenvKeysOnly, EnvCredentials } from "./dotenv-view.js";

const BODY = ["MIIEvQIBADANBgkqhkiG9w0BAQEFAASC", "c2VjcmV0LWtleS1ib2R5LWxpbmUtdHdv", "bGFzdC1saW5lLW9mLXRoZS1rZXk=="];
const LINES = ["# app", `KEY="-----BEGIN PRIVATE KEY-----`, ...BODY, `-----END PRIVATE KEY-----"`, "PORT=3000", `# OLD='first-old-part`, `# second-old-part'`, "HOST: db.internal.example"];
const HIDDEN = [...BODY, "first-old-part", "second-old-part", "db.internal.example", "3000"];

let dir: string;
let file: string;
beforeAll(() => { dir = mkdtempSync(join(tmpdir(), "dotenv-view-")); file = join(dir, ".env"); writeFileSync(file, LINES.join("\n") + "\n"); });
afterAll(() => rmSync(dir, { recursive: true, force: true }));

const viewed = (content: string) => String(dotenvKeysOnly({ content }, file).content);
const hidesAll = (out: string) => { for (const v of HIDDEN) expect(out, v).not.toContain(v); };

describe("a tool's own print of the file", () => {
  const numbered = (from: number, to: number) => LINES.slice(from - 1, to).map((l, i) => `${from + i}\t${l}`).join("\n");

  it("the whole file: names and line numbers, no line of any value", () => {
    const out = viewed(numbered(1, LINES.length));
    hidesAll(out);
    expect(out).toContain("1\t# app\n2\tKEY=<set>\n3\t<set>\n4\t<set>\n5\t<set>\n6\t<set>\n7\tPORT=<set>\n8\t# OLD=<set>\n9\t<set>\n10\tHOST: <set>");
  });

  it("a page that opens inside a value", () => {
    for (let from = 3; from <= 6; from++) hidesAll(viewed(`[Lines ${from}-10 of 10]\n${numbered(from, 10)}`));
    expect(viewed(`[Lines 3-4 of 10]\n${numbered(3, 4)}`)).toContain("[Lines 3-4 of 10]\n3\t<set>\n4\t<set>");
  });

  it("a search that matched a line inside a value", () => {
    hidesAll(viewed(`${file}:5:${BODY[2]}\n${file}-6-${LINES[5]}\n${file}:7:PORT=3000`));
  });

  it("a long line the tool cut short", () => {
    expect(viewed(`4\t${BODY[1].slice(0, 20)}… [truncated]`)).not.toContain(BODY[1].slice(0, 12));
  });
});

describe("a command that read it", () => {
  const ran = (text: string, ...files: string[]) => { const c = new EnvCredentials(files.length ? files : [file]); return { text: c.mask(text), note: c.note() }; };

  it("no line of the key, however the file was printed, and every setting", () => {
    for (const text of [LINES.join("\n"), LINES.join("\r\n"), LINES.slice(3).join("\n"), LINES.map((l) => `+${l}`).join("\n"), [...LINES].sort().join("\n"), `key is ${BODY[0]}!`]) {
      const out = ran(text);
      for (const v of BODY) expect(out.text, text.slice(0, 20)).not.toContain(v);
      expect(out.note).toContain("KEY");
    }
    expect(ran(LINES.join("\n")).text).toContain("PORT=3000");
    expect(ran(LINES.join("\n")).text).toContain("HOST: db.internal.example");
  });

  it("a value that is a word, or short, only where its name or its own line says it is one", () => {
    const f = join(dir, ".env.words");
    writeFileSync(f, "POSTGRES_PASSWORD=postgres\nDB_PASS=ab12\nAPI_KEY=your_key_here\nREDIS_URL=redis://:s3cr3tpass@host:6379\n");
    const out = ran(`postgres is ready, ab12 tests\nPOSTGRES_PASSWORD=postgres\n{"DB_PASS":"ab12"}\npostgres\nab12\nAPI_KEY=your_key_here\npw s3cr3tpass at redis://:s3cr3tpass@host:6379`, f).text;
    expect(out).toBe(`postgres is ready, ab12 tests\nPOSTGRES_PASSWORD=<set>\n{"DB_PASS":"<set>"}\n<set>\n<set>\nAPI_KEY=your_key_here\npw <set> at <set>`);
  });

  it("changes nothing and says nothing where no credential stands", () => {
    const text = "const x = 5;\nDuration=4s\nKEY=other\nif (a === b) { c => d }";
    expect(ran(text)).toEqual({ text, note: null });
  });

  it("judges a megabyte against a file of thousands of values in linear time", () => {
    const big = join(dir, ".env.big");
    writeFileSync(big, Array.from({ length: 12_000 }, (_, i) => `DATABASE_KEY_${i}=postgres-key-for-name_${i}`).join("\n"));
    for (const text of ["postgres-key-for-nobody and more\n".repeat(30_000), "a".repeat(1 << 20), "a=".repeat(1 << 19), "KEY ".repeat(1 << 18)]) {
      const started = performance.now();
      ran(text, big);
      expect(performance.now() - started, text.slice(0, 12)).toBeLessThan(8000);
    }
  });
});
