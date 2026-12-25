// The one reader of a dotenv file: what loads as which value, and that no
// line of a value, or of one commented out, is left in what is shown.
import { describe, expect, it } from "vitest";
import { isEnvCredential, parseEnvFile } from "./env-file.js";

const BODY = ["MIIEvQIBADANBgkqhkiG9w0BAQEFAASC", "c2VjcmV0LWtleS1ib2R5LWxpbmUtdHdv", "bGFzdC1saW5lLW9mLXRoZS1rZXk9PT0=="];
const PEM = ["-----BEGIN PRIVATE KEY-----", ...BODY, "-----END PRIVATE KEY-----"].join("\n");
const shown = (text: string) => parseEnvFile(text).lines.map((l) => l.shown).join("\n");
const loaded = (text: string) => Object.fromEntries(parseEnvFile(text).assignments.map((a) => [a.name, a.value]));

describe("what a dotenv file loads", () => {
  it.each([
    ["A=1\nB=two words\n", { A: "1", B: "two words" }],
    ["export A=1\n  export  B = 2 \n", { A: "1", B: "2" }],
    ["A: yaml style\n", { A: "yaml style" }],
    [`A="x # not a comment" # one\nB='it''s'\nC=\`b"q\`\n`, { A: "x # not a comment", B: "'it''s'", C: `b"q` }],
    ["A=plain # comment\nEMPTY=\n", { A: "plain", EMPTY: "" }],
    [`A="one\\ntwo"\nB='one\\ntwo'\n`, { A: "one\ntwo", B: "one\\ntwo" }],
    [`A="line one\nline two"\nB=2\n`, { A: "line one\nline two", B: "2" }],
    ["A=1\r\nB=2\rC=3", { A: "1", B: "2", C: "3" }],
    [`A="say \\"hi\\""\n`, { A: `say \\"hi\\"` }],
    ["A=ends with \\\nB=2\n", { A: "ends with \\", B: "2" }],
  ])("%j", (text, want) => expect(loaded(text)).toEqual(want));

  it("a quote that never closes is an ordinary character of a one-line value", () => {
    expect(loaded(`A="open\nB=2\n`)).toEqual({ A: `"open`, B: "2" });
  });

  it("says where each value is written, quotes included", () => {
    const text = `# c\r\nA=1\r\nKEY="${PEM}" # note\r\n# OLD=gone\r\n`;
    const { assignments } = parseEnvFile(text);
    expect(assignments.map((a) => [a.name, text.slice(a.start, a.end), a.commented])).toEqual([
      ["A", "1", false], ["KEY", `"${PEM}"`, false], ["OLD", "gone", true],
    ]);
  });
});

describe("what is shown of one", () => {
  it.each([
    ["double quotes", `KEY="${PEM}"\nPORT=3000\n`],
    ["single quotes", `KEY='${PEM}'\nPORT=3000\n`],
    ["back quotes", `KEY=\`${PEM}\`\nPORT=3000\n`],
    ["no quotes", `KEY=${PEM}\nPORT=3000\n`],
    ["CRLF", `KEY="${PEM}"\nPORT=3000\n`.replace(/\n/g, "\r\n")],
    ["a quote that never closes", `KEY="${PEM.split("\n").slice(0, 4).join("\n")}\nPORT=3000\n`],
    ["commented out", `# KEY="${PEM.replace(/\n/g, "\n# ")}"\nPORT=3000\n`],
    ["on lines of its own", `${PEM}\nPORT=3000\n`],
  ])("no line of a private key in %s, and the name after it", (_kind, text) => {
    const out = shown(text);
    for (const line of BODY) expect(out).not.toContain(line.slice(0, 12));
    expect(out).toContain("PORT=<set>");
  });

  it("keeps names, comments, blank lines and empty values", () => {
    expect(shown("# app config\n\nexport A=1\nEMPTY=\nB: 2\n#C=3\nexport D\n")).toBe("# app config\n\nexport A=<set>\nEMPTY=\nB: <set>\n#C=<set>\nexport D\n");
  });

  it("masks a key standing in a comment that assigns nothing", () => {
    expect(shown(`# old one: ghp_${"aB3dE5fG7h".repeat(4).slice(0, 36)}`)).not.toContain("aB3dE5fG7h");
  });

  it("is linear in the text", () => {
    const nasty = [
      `KEY="${"x".repeat(1 << 20)}`, "A=\"\n'\n".repeat(1 << 17), `K=-----BEGIN PRIVATE KEY-----\n`.repeat(1 << 15), `A='x\\'\n`.repeat(1 << 17), "a".repeat(1 << 20),
      "# " + "a ".repeat(1 << 19), "=".repeat(1 << 20),
    ];
    for (const text of nasty) {
      const started = performance.now();
      parseEnvFile(text);
      expect(performance.now() - started, text.slice(0, 20)).toBeLessThan(4000);
    }
  });
});

describe("which assignments are credentials, by their facts", () => {
  const credentials = (text: string) => parseEnvFile(text).assignments.filter(isEnvCredential).map((a) => a.name);
  it("a credential's name, a password in an address, a vendor's format", () => {
    const groq = `gsk_${"aB3dE5fG7hJ9kL2mN4pQ6rS8tU1vW3xY5zA7bC9dE2fG4hJ6kL8m"}`;
    expect(credentials(`DB_PASS=x1\nDATABASE_URL=postgres://app:pw@db/app\nREDIS=redis://:pw@db\nTHING=${groq}\nCERT="${PEM}"`)).toEqual(["DB_PASS", "DATABASE_URL", "REDIS", "THING", "CERT"]);
  });
  it("not a setting, a stand-in, a switch or another variable", () => {
    expect(credentials("NODE_ENV=development\nDATABASE_URL=postgres://localhost:5432/app\nAPI_KEY=your_key_here\nUSE_TOKEN=true\nA_TOKEN=${B_TOKEN}\nB_SECRET=\n")).toEqual([]);
  });
});
