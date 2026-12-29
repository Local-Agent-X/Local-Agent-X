import { describe, expect, it, vi } from "vitest";
import { redactedEnds } from "./redacted-ends.js";
import { redactString } from "./redactor.js";

const scanned: number[] = [];
vi.mock("../security/secrets/index.js", async (importOriginal) => {
  const real = await importOriginal<typeof import("../security/secrets/index.js")>();
  const counted = <T>(scan: (text: string, ...rest: never[]) => T) => (text: string, ...rest: never[]): T => { scanned.push(text.length); return scan(text, ...rest); };
  return { ...real, secretsWithEffect: counted(real.secretsWithEffect as never), redactSecrets: counted(real.redactSecrets) };
});

const KEY = "sk_live_4eC39HqLyjWDarjtT1zdp7dc";
const row = (i: number) => `{"id":${i},"name":"Anna Example","amount":"${i * 7} EUR"},`;
const rows = (chars: number) => Array.from({ length: Math.ceil(chars / row(1000).length) }, (_, i) => row(i + 1000)).join("");
const pemLines = (n: number) => Array.from({ length: n }, (_, i) => `MIIEvQIBADANBgkqhkiG9w0BAQEFAASCline${i}`).join("\n");

describe("the ends of a long text, masked", () => {
  it("are what masking all of it gives", () => {
    const [a, b] = [`{"key":"${KEY}","to":"acct_1","rows":[`, `],"note":"Authorization: Bearer abcdefghijklmnop0123","last":"${KEY}"}`];
    for (const text of [a + rows(300_000) + b, `charge=ch_1&amount=5000&note=${"All paid. ".repeat(20_000)}&end=1`]) {
      const whole = redactString(text).redacted, ends = redactedEnds(text)!;
      expect(ends.start.slice(0, 300)).toBe(whole.slice(0, 300));
      expect(ends.end.slice(-300)).toBe(whole.slice(-300));
      expect(ends.start.length).toBeGreaterThan(300);
      expect(ends.end.length).toBeGreaterThan(300);
    }
  });

  it("read no more of a text the longer it is", () => {
    const readOf = (text: string) => { scanned.length = 0; redactedEnds(text); return scanned.reduce((a, b) => a + b, 0); };
    expect(redactedEnds("x ".repeat(50_000))).toBeNull();
    expect(readOf("x ".repeat(100_000))).toBeGreaterThan(0);
    expect(readOf("x ".repeat(5_000_000))).toBe(readOf("x ".repeat(100_000)));
  });

  it("never hold the half of a key block or of one long run", () => {
    const begin = "-----BEGIN PRIVATE KEY-----\n", end = "\n-----END PRIVATE KEY-----";
    const block = redactedEnds(`first\n${begin}${pemLines(9_000)}${end}\nlast`)!;
    expect(block).toEqual({ start: "first\n", end: "\nlast" });
    const jwt = `eyJ${"hbGciOiJIUzI1NiJ9".repeat(9_000)}`;
    expect(redactedEnds(`{"token":"${jwt}","n":1}`)).toEqual({ start: '{"token":"', end: '","n":1}' });
  });

  it("stop before what is found across the place they stop at", () => {
    // Addresses back to back, a comma in each one's password: wherever a cut
    // comes, it comes in one, and moved along it comes at every place in it.
    const url = "postgres://anna:k7Qz,w9Xr@db.test/x ";
    expect(redactString(url).redacted).not.toMatch(/k7Qz|w9Xr/);
    for (let by = 0; by < url.length; by++) {
      const { start, end } = redactedEnds("-".repeat(by) + " " + url.repeat(4_000) + "-".repeat(by))!;
      expect(`${start}\n${end}`, String(by)).not.toMatch(/k7Qz|w9Xr/);
    }
  });
});
