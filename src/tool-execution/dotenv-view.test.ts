// What reaches the model of a dotenv file, whichever channel printed it: a
// page of the file, a search over it, a command that read it. Before
// 2026-12-25 only the first line of a value was masked.
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { dotenvCommandKeysOnly, dotenvKeysOnly } from "./dotenv-view.js";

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
  const ran = (content: string) => dotenvCommandKeysOnly({ content }, [file]);

  it("the file whole, or lines from inside a value: masked", () => {
    for (const text of [LINES.join("\n"), LINES.slice(3).join("\n"), LINES.map((l) => `+${l}`).join("\n"), [...LINES].sort().join("\n")]) {
      const out = ran(text);
      if (out) hidesAll(String(out.content));
      expect(out, text.slice(0, 20)).not.toBeNull();
    }
  });

  it("a value, or part of one, printed some other way: null, so all of it is withheld", () => {
    expect(ran(`key is ${BODY[0]}!`)).toBeNull();
    expect(ran("old was first-old-part")).toBeNull();
  });

  it("the result's metadata, which its header prints, is judged with its text", () => {
    const out = dotenvCommandKeysOnly({ content: "ok", metadata: { stderr: LINES.join("\n"), exit_code: 0 } }, [file])!;
    hidesAll(JSON.stringify(out.metadata));
    expect(out.metadata).toMatchObject({ exit_code: 0 });
    expect(dotenvCommandKeysOnly({ content: "ok", metadata: { stderr: `key ${BODY[0]}` } }, [file])).toBeNull();
  });

  it("leaves what is not the file's", () => {
    expect(String(ran("built in 3s\n}\ndone")!.content)).toContain("built in 3s\n}\ndone");
  });

  it("judges a megabyte against a file of thousands of values in linear time", () => {
    const big = join(dir, ".env.big");
    writeFileSync(big, Array.from({ length: 12_000 }, (_, i) => `DATABASE_URL_${i}=postgres://localhost:5432/name_${i}`).join("\n"));
    const output = "postgres://localhost:5432/other and more\n".repeat(25_000);
    const started = performance.now();
    expect(dotenvCommandKeysOnly({ content: output }, [big])).not.toBeNull();
    expect(performance.now() - started).toBeLessThan(8000);
  });
});
