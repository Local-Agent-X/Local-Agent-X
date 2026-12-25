// Where a credential of a file is found in a command's output, and what stays.
import { describe, expect, it } from "vitest";
import { envCredentials, parseEnvFile } from "../security/secrets/index.js";
import { EnvMask } from "./env-mask.js";

const BODY = ["MIIEvQIBADANBgkqhkiG9w0BAQEFAASC", "c2VjcmV0LWtleS1ib2R5LWxpbmUtdHdv", "Zz9="];
const PEM = ["-----BEGIN PRIVATE KEY-----", ...BODY, "-----END PRIVATE KEY-----"].join("\n");
const ENV = `APP_SECRET="q7RzLm2Vx9Tb4Kd8Ws3N+/a b"\nPEM_KEY="${PEM}"\nDB_PASSWORD=postgres\nSHORT_TOKEN=Ab3x\nURLPW=postgres://u:pw9@h/db\nPORT=3000\n`;
const over = (text: string, printed = false, env = ENV) => {
  const mask = new EnvMask(envCredentials(parseEnvFile(env).assignments).map((credential) => ({ credential, from: "/x/.env" })), printed);
  return mask.mask(text);
};

describe("a strong value, wherever it stands", () => {
  const V = "q7RzLm2Vx9Tb4Kd8Ws3N+/a b";
  it.each([
    ["alone", V], ["inside a word", `xx${V}yy`], ["percent-encoded", encodeURIComponent(V)], ["in JSON", JSON.stringify({ v: V })], ["in Python", `{'APP_SECRET': '${V}'}`], ["coloured", `\x1b[32m${V}\x1b[0m`],
  ])("%s", (_form, text) => expect(over(text)).toBe(text.replace(encodeURIComponent(V), "<set>").replace(V, "<set>")));

  it("over several lines: every line of it, short ones too, whatever is printed beside them", () => {
    for (const text of [PEM, PEM.replace(/\n/g, "\r\n"), BODY.join("\n"), PEM.replace(/^/gm, "+"), PEM.replace(/\n/g, "\\n")]) for (const line of BODY) expect(over(text), text.slice(0, 12)).not.toContain(line);
  });
});

describe("a weak one", () => {
  it.each([
    "SHORT_TOKEN=Ab3x", "SHORT_TOKEN: Ab3x", `{"SHORT_TOKEN":"Ab3x"}`, "SHORT_TOKEN => 'Ab3x'", "| SHORT_TOKEN | Ab3x |", "SHORT_TOKEN                    Ab3x", "MY_SHORT_TOKEN=Ab3x", "export SHORT_TOKEN='Ab3x'",
  ])("is hidden in its own assignment: %s", (text) => expect(over(text)).toBe(text.replace("Ab3x", "<set>")));
  it("and as an address's password", () => expect(over("postgres://u:pw9@h/db is up at postgres")).toBe("postgres://u:<set>@h/db is up at postgres"));

  it.each(["postgres is ready\npostgres\n db | postgres", "token is Ab3x ok", "Ab3x", "PORT=3000", "const x = 5;\nDuration=4s\nif (a === b) { c => d }", "DB_HOST=postgres", "password: other"])("and nowhere else: %j", (text) => expect(over(text)).toBe(text));

  it("in the text of the file itself, alone on a line is a value too", () => {
    expect(over("3000\npostgres\nAb3x\nlen 4 Ab3x\nuser postgres", true)).toBe("3000\n<set>\n<set>\nlen 4 <set>\nuser postgres");
  });
});

it("a megabyte against thousands of values, in linear time", () => {
  const big = Array.from({ length: 12_000 }, (_, i) => `DATABASE_KEY_${i}=pg-K3y-for-name_${i}x9Q`).join("\n");
  for (const text of ["pg-K3y-for-nobody and more\n".repeat(35_000), "a".repeat(1 << 20), "a=".repeat(1 << 19), "KEY ".repeat(1 << 18), "KEY  ".repeat(1 << 17), ":a@".repeat(1 << 18), " ".repeat(1 << 20)]) {
    const started = performance.now();
    over(text, true, big);
    expect(performance.now() - started, text.slice(0, 12)).toBeLessThan(8000);
  }
}, 60_000);
