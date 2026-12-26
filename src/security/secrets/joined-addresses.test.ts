// Addresses written one behind another, with masks and labels among them. What
// hides one address used to take in the scheme of the next, or the label of a
// value, and leave that one's secret in sight; and two matches over the same
// stretch hid the first of them alone. No secret in such a line is left by any
// of the readers that hide.
import { describe, expect, it } from "vitest";
import { maskSecretValues } from "../../data-lineage/secret-values.js";
import { redact } from "./credential-patterns.js";
import { maskErrorText } from "./error-text-mask.js";
import { redactSecrets } from "./secret-scanner.js";

const READERS: Record<string, (text: string) => string> = { redact, redactSecrets, output: (text) => maskSecretValues(text).text, "error text": maskErrorText };

let state = 31;
const next = () => { state = (state + 0x6d2b79f5) | 0; let t = Math.imul(state ^ (state >>> 15), 1 | state); t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t; return ((t ^ (t >>> 14)) >>> 0) / 4294967296; };
const pick = <T>(from: readonly T[]): T => from[Math.floor(next() * from.length)];
const secretOf = (n: number) => Array.from({ length: n }, () => pick([..."abcdefghjkmnpqrstuvwxyzABCDEFGHJKMNPQRSTUVWXYZ23456789"])).join("");

const SCHEMES = ["https://", "postgres://", "mysql://", "ftp://", "redis+tls://"];
const MASKS = ["****", "[REDACTED]", "aB3x****", "[REDACTED:JWT]", "aB3x...[REDACTED]"];
const HOSTS = ["h1", "h.example", "h.example/x", "b"];
const JOINS = ["", "", ",", ", ", ";", "&", " ", "\n", "|"];

describe("addresses joined in one line", () => {
  it("leave no password, and no value of a label between them, in sight", () => {
    const left: string[] = [];
    for (let i = 0; i < 12_000; i++) {
      const secrets: string[] = [];
      const secret = (n: number) => { secrets.push(secretOf(n)); return secrets.at(-1)!; };
      const address = (): string => `${pick(SCHEMES)}${next() < 0.6 ? `shop:${secret(pick([10, 14, 30]))}` : `app:${pick(MASKS)}`}@${pick(HOSTS)}${pick(JOINS)}`;
      const label = (): string => `${pick(["token", "password", "api_key", "client_secret"])}${pick(["=", ": ", " = ", "=\"", ": '"])}${secret(16)}${pick([" ", "\n"])}`;
      const text = Array.from({ length: 1 + Math.floor(next() * 3) }, () => Array.from({ length: 1 + Math.floor(next() * 4) }, address).join("") + (next() < 0.5 ? label() : " ")).join("");
      for (const [name, read] of Object.entries(READERS)) {
        const out = read(text);
        for (const s of secrets) if (out.includes(s)) left.push(`${name}: ${s} in ${text}\n      ${out}`);
      }
    }
    expect(left.length, left.slice(0, 5).join("\n")).toBe(0);
  }, 120_000);

  it("a list of them with no path is hidden to its last", () => {
    const text = "https://u:Winter9Lamp@h1,https://u:Copper7Horse@h2,https://u:Violet5Rain@h3";
    for (const [name, read] of Object.entries(READERS)) expect(read(text), name).not.toMatch(/Winter9Lamp|Copper7Horse|Violet5Rain/);
  });

  it("a value whose label stands behind a mask, in the value of another label, is hidden", () => {
    expect(redact("secret=aB3x...[REDACTED]//h/x?a=1&pwd=fUsIAIjP1mKo2c")).not.toContain("fUsIAIjP1mKo2c");
    const inValue = "cookie=zfmi4EMzZyxoYMmvhttps://shop:JDHNeL8kDFKy2Cc0@b/token: KnMiqdD9j2RPlJ3m;";
    for (const [name, read] of Object.entries(READERS)) expect(read(inValue), name).not.toMatch(/JDHNeL8kDFKy2Cc0|KnMiqdD9j2RPlJ3m/);
    const masked = "token: aB3x...[REDACTED];secret=[REDACTED] password=****";
    expect(redact(masked)).toBe(masked);
  });

  it("a vendor's key taken in with a longer value is remembered by itself", () => {
    const key = `ghp_${secretOf(36)}`;
    const { text, values } = maskSecretValues(`secret=${secretOf(16)};token: ${key}`);
    expect(text).not.toContain(key);
    expect(values).toContain(key);
  });

  it("text behind two matches that overlap stays as it is", () => {
    const text = "postgres://app:Winter9Lamp@h.example/x?password=Copper7Horse12 the host is up";
    expect(redactSecrets(text)).toBe("[REDACTED:Database Connection String] the host is up");
  });
});
