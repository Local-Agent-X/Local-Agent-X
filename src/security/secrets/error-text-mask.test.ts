// The error-text tier: provider errors and log lines, where nothing standing in
// a credential's place may stay readable. The two lists the Claude and Codex
// transports used to carry are kept here word for word, so nothing they masked
// can come back.
import { readFileSync } from "node:fs";
import { dirname, join, relative } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createLogger } from "../../logger.js";
import { CREDENTIAL_PATTERNS, redact } from "./credential-patterns.js";
import { maskErrorText } from "./error-text-mask.js";
import { registerRedactedSecretValue, unregisterRedactedSecretValue } from "./known-secrets.js";

const K = "Zq8Rk2Wm5Tn9Xc4Vb7Lp";
const HEX = "3f9a1c0e7b2d4f6a8c1e0b9d7f5a3c2e";

const claudeList = (s: string) => s
  .replace(/sk-ant-[a-zA-Z0-9_-]+/g, "[M]").replace(/oauth:[a-zA-Z0-9_\-.]+/g, "[M]").replace(/Bearer\s+[a-zA-Z0-9_\-.]+/gi, "Bearer [M]");
const codexList = (s: string) => s.replace(/sk-[a-zA-Z0-9_-]+/g, "[M]").replace(/Bearer\s+[a-zA-Z0-9_\-.]+/gi, "Bearer [M]");

const BODIES: Record<string, string> = {
  mixed: K, "long mixed": K + K, hex: HEX, "lower case": "correcthorse", "all caps": "ABCDEFGH", "caps code": "ZQ8R-K2WM", "caps name": "HUNTER_TWO",
  "hyphenated words": "correct-horse-battery-staple", short: "Zq8", digits: "1234", "with - and _": `Zq8_Rk2-Wm5_${K}`, camel: "accessToken",
};
const PREFIXES = ["sk-", "sk-ant-", "sk-ant-api03-", "sk-ant-oat01-", "sk-proj-", "sk-svcacct-", "sk-admin-", "sk-or-v1-", "sk-kimi-", "oauth:", "Bearer ", "bearer  ", "Bearer\n", "Authorization: Bearer "];
const PLACES: Record<string, (c: string) => string> = {
  prose: (c) => `401 refused: ${c} is not valid`, JSON: (c) => JSON.stringify({ error: { message: "refused", sent: c } }), "after a letter": (c) => `x${c}`,
  "after a word": (c) => `token${c}`, "after an underscore": (c) => `key_${c}`, "after an escape": (c) => `sent:\\n${c}`, encoded: (c) => `k%3D${c}`, "at the end of a sentence": (c) => `refused ${c}.`,
};

describe("maskErrorText", () => {
  const cases = PREFIXES.flatMap((p) => Object.entries(BODIES).map(([name, body]) => [p, name, body] as const));
  it.each(cases)("hides everything the old transport lists hid: %j with a %s value", (prefix, _name, body) => {
    for (const [place, quote] of Object.entries(PLACES)) {
      const text = quote(prefix + body);
      const hidden = !claudeList(text).includes(body) || !codexList(text).includes(body);
      const out = maskErrorText(text);
      if (hidden) expect(out, `${place}: ${text}`).not.toContain(body);
      expect(maskErrorText(out), place).toBe(out);
    }
  });

  it.each([
    ["Bearer Zq8R%2Fk2Wm%2BXc", "Bearer [REDACTED]"],
    ["Bearer Zq8R:k2Wm5Tn9", "Bearer [REDACTED]"],
    [`Bearer "${K}"`, 'Bearer "[REDACTED]"'],
    [`"Bearer", "${K}"`, '"Bearer", "[REDACTED]"'],
    [`Bearer: ${K}`, "Bearer: [REDACTED]"],
    [`Bearer=${K}`, "Bearer=[REDACTED]"],
    [`Bearer\\n${K}`, "Bearer\\n[REDACTED]"],
    [`Authorization%3A%20Bearer%20${K}`, "Authorization%3A%20Bearer%20[REDACTED]"],
    [`Authorization: ApiKey ${K}`, "Authorization: ApiKey [REDACTED]"],
    ["Authorization: Basic dTpw", "Authorization: Basic [REDACTED]"],
    ["authorization: Zq8Rk2Wm", "authorization: [REDACTED]"],
    ['{"api_key":"Zq8Rk2Wm"}', '{"api_key":"[REDACTED]"}'],
    ['{\\"api_key\\":\\"Zq8Rk2Wm\\"}', '{\\"api_key\\":\\"[REDACTED]\\"}'],
    ["x-api-key: Zq8Rk2Wm", "x-api-key: [REDACTED]"],
    ["GET /v1?key=Zq8Rk2Wm failed", "GET /v1?key=[REDACTED] failed"],
    ["GET /v1?a=1&api_key=Zq8R failed", "GET /v1?a=1&api_key=[REDACTED] failed"],
    ["Bearer Zq8Rk2Wm[REDACTED]", "Bearer [REDACTED]"],
    ["sk-Zq8R...[REDACTED]", "[REDACTED]"],
    ["sk-lm-Zq8Rk2Wm:5Tn9Xc4Vb7Lp", "[REDACTED]"],
    [`csk-${K.toLowerCase()}`, "c[REDACTED]"],
    ["sk%2Dproj%2DZq8Rk2Wm", "[REDACTED]"],
    [`xsk-proj-${HEX}`, "x[REDACTED]"],
    [`risk-sk-${K}`, "ri[REDACTED]"],
    ["task-sk-Zq8Rk2Wm", "task-[REDACTED]"],
    [`${HEX}.Zq8Rk2Wm5Tn9Xc4Vb7LpZq8R`, "[REDACTED]"],
    ["xeyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxIn0.c2ln", "xeyJh...[REDACTED]"],
    ["key AIzaZq8Rk2Wm", "key [REDACTED]"],
    [`xai-${K}`, "[REDACTED]"],
    [`Incorrect API key provided: ${K}. You can`, "Incorrect API key provided: [REDACTED]. You can"],
    [`API key: ${HEX}`, "API key: [REDACTED]"],
    [`Invalid API key ${K}`, "Invalid API key [REDACTED]"],
    [`api key '${K}' not valid`, "api key '[REDACTED]' not valid"],
    [`Bearer token ${K}`, "Bearer token [REDACTED]"],
    ...["`", "[", "(", "{", "&quot;", "%2520"].map((open): [string, string] => [`Bearer ${open}${K}`, `Bearer ${open}[REDACTED]`]),
    [`Authorization: Custom ${K}`, "Authorization: Custom [REDACTED]"],
    [`{"secret":["${K}"]}`, '{"secret":["[REDACTED]"]}'],
    ['{"password":"hunter"}', '{"password":"[REDACTED]"}'],
    [`"key":"${K}"`, '"key":"[REDACTED]"'],
    [`https://${K}@host/x`, "https://[REDACTED]@host/x"],
    [`GET /x?X-Amz-Signature=${HEX} failed`, "GET /x?X-Amz-Signature=[REDACTED] failed"],
  ])("masks %j", (text, masked) => {
    const out = maskErrorText(text);
    expect(out).toBe(masked);
    expect(maskErrorText(out)).toBe(out);
  });

  it("takes a number for a password only under a password's name", () => {
    expect(maskErrorText("password: 48213377")).toBe("password: [REDACTED]");
    expect(maskErrorText("pin: 4821")).toBe("pin: [REDACTED]");
    expect(redact("tokens token: 128000000000")).toBe("tokens token: 128000000000");
    expect(redact("password: 128000000000")).not.toContain("128000000000");
  });

  it("masks every cookie of a header, and none of a Set-Cookie's attributes", () => {
    expect(maskErrorText(`Cookie: theme=dark; session=${K}`)).not.toMatch(/dark|Zq8R/);
    const set = maskErrorText(`Set-Cookie: sid=${K}; Path=/x; Max-Age=60`);
    expect(set).not.toContain("Zq8R");
    expect(set).toContain("Path=/x; Max-Age=60");
  });

  it("changes nothing on a second pass over several values in one query", () => {
    const once = maskErrorText(`client_secret=${K}&code=${K}&code_verifier=${K}`);
    expect(once).not.toContain("Zq8R");
    expect(maskErrorText(once)).toBe(once);
  });

  it("masks a URL password with a slash in it", () => {
    expect(maskErrorText("GET https://user:pa/ss@host/x failed")).not.toMatch(/pa\/ss/);
  });

  it("masks a private key whose END was cut off", () => {
    expect(maskErrorText(`bad -----BEGIN PRIVATE KEY-----\nMIIE${K}\n${K}${K} was refused`)).toBe("bad [REDACTED] was refused");
  });

  it.each([
    "Slack refused the bot token: invalid_auth", "Discord refused the token: Unauthorized", "token: invalid_grant", "redis://localhost:6379", "postgres://localhost:5432/shop_dev",
    "max_tokens: 1280000 > 1048576", "1100000 tokens: 1090000 tokens", "api_key: 12345678",
    "Invalid API key provided", "No API key found for provider openai", "API key: missing", "the API key was rejected by the server", "token limit reached for claude-opus-5-6",
    "authorization: by-policy", "git clone ssh://git@github.com/x/y.git", "GET http://localhost:3000/@vite/client", "https://medium.com/@someone",
    "session expired, sign in again", "tokens in=12000 out=300", "per-token cost for gpt-4o-mini-2024-07-18",
    "the task-runner setting", "disk-full on disk-01", "a risk-free trial", "ask-user", "C:\\task-runner\\bin", `task-${HEX}`, "asterisk-pbx",
    "send a Bearer token.", "missing Bearer authentication", 'WWW-Authenticate: Bearer realm="api", error="invalid_token"', "password: incorrect", "token: 401", "token expired",
    "urn:ietf:params:oauth:grant-type:device_code", "model xai-grok-4-0709-fast not found", "request id req_011CSHoEeqs5C35K2UUqR7Fy", "commit 795fec8ae1db8b7518379f1f451f9153b224f6cf",
    "closed code=1006", "max_tokens=4096",
  ])("leaves %j", (text) => {
    expect(maskErrorText(text)).toBe(text);
  });

  it("finds a stored secret at a cost that does not follow how many are stored", () => {
    const stored = Array.from({ length: 2000 }, (_, i) => `v${i}-${HEX.slice(i % 9)}${K}`);
    const line = "[canonical-loop.turn] op=op_019a2b step 14 tool=bash took 1532ms at src/server/index.ts:122:14";
    const perLine = () => Math.min(...[1, 2, 3].map(() => { const t = performance.now(); for (let i = 0; i < 2000; i++) maskErrorText(line); return performance.now() - t; }));
    const before = perLine();
    for (const value of stored) registerRedactedSecretValue(value);
    try {
      expect(perLine()).toBeLessThan(before * 3 + 20);
      expect(maskErrorText(`refused ${stored[1234]}!`)).toBe("refused [REDACTED_SECRET]!");
    } finally {
      for (const value of stored) unregisterRedactedSecretValue(value);
    }
    expect(maskErrorText(`x ${stored[7].slice(0, 5)}`)).toBe(`x ${stored[7].slice(0, 5)}`);
  }, 60_000);

  it("masks a stored secret of no known shape", () => {
    const stored = "plain-looking-7-stored-value";
    registerRedactedSecretValue(stored);
    try { expect(maskErrorText(`refused ${stored}!`)).toBe("refused [REDACTED_SECRET]!"); } finally { unregisterRedactedSecretValue(stored); }
  });
});

describe("the cost of masking", () => {
  /** What the catalog alone takes, which every text already paid before either tier. */
  const catalogOnly = (s: string) => { for (const { regex } of CREDENTIAL_PATTERNS) s.replace(new RegExp(regex.source, regex.flags), "x"); };
  const best = (run: (s: string) => void, s: string) => Math.min(...[1, 2, 3].map(() => { const t = performance.now(); run(s); return performance.now() - t; }));

  const fill = (unit: string) => (n: number) => unit.repeat(Math.ceil(n / unit.length));
  const run = (head: string, unit: string, tail: string) => (n: number) => head + fill(unit)(n) + tail;
  const INPUTS: Record<string, (n: number) => string> = {
    "Bearer 1====a": run("Bearer 1", "=", "a"), "authorization: 1----a": run("authorization: 1", "-", "a"), "Bearer A////B": run("Bearer A", "/", "B"),
    "Bearer and spaces": run("Bearer", " ", "!"), "authorization and spaces": run("authorization", " ", "!"), "authorization: and spaces": run("authorization:", " ", "!"),
    "Bearer value then a cut mask": run("Bearer ", "a/", "[REDACTED"), "sk- then dots": run("sk-", "a", "...[REDACTE"), "Bearer %20": run("Bearer", "%20", "!"), "cookie: aaaa": run("cookie: ", "a", ""), "https://aaaa": run("https://", "a", ""), "https://a:bbbb": run("https://a:", "b", ""), "BEGIN then a long body": run("-----BEGIN PRIVATE KEY-----", "A", ""),
    ...Object.fromEntries(["eyJ", "xeyJaaaaaaaaaa", "eyJaaaaaaaaaaaa.", ".eyJ", "a.eyJaaaaaaaaaaaaa", "sk-", "xsk-", "task-", "sk-a:", "sk-ant-api03-", "sk-proj-", "sk-or-v1-", "xai-", "csk-", "gsk_", "hf_", "pplx-", "nvapi-", "sk_",
      "GOCSPX-", "xapp-1-AAAAA-", "rk_live_", "whsec_", "ASIA", "AIza", "AQ.", "ya29.", `${HEX}.`, "Bearer ", "Bearer a ", "Bearer:", "bearer", "oauth:", "authorization:", "authorization: Basic ", "api_key", "api_key=", "?key=",
      "%20", "\\n", "[REDACTED]", "-----BEGIN PRIVATE KEY-----", "-----BEGIN PRIVATE KEY-----\n-----END CERTIFICATE-----", "API key provided ", "api key: ", "token ", "Cookie: a=b; ", "https://a:", "https://a@", "\"password\":\"", "Bearer [", "&quot;", "authorization: a ", "=", "-", "a", "0", " "].map((u) => [`${JSON.stringify(u)} repeated`, fill(u)])),
  };

  it.each(Object.entries(INPUTS))("stays within reach of the catalog's own time on %s", (_name, make) => {
    for (const n of [100_000, 1_000_000]) {
      const text = make(n);
      // The allowance beside it is a scan's worth of noise, not a stall.
      const allowed = 4 * best(catalogOnly, text) + (n / 100_000) * 15;
      expect(best(redact, text), `redact, ${n} characters`).toBeLessThan(allowed);
      expect(best(maskErrorText, text), `maskErrorText, ${n} characters`).toBeLessThan(allowed);
    }
  }, 60_000);
});

describe("the logger", () => {
  afterEach(() => vi.restoreAllMocks());

  it("masks every line it writes, the arguments beside the message included", () => {
    const lines: string[] = [];
    vi.spyOn(console, "error").mockImplementation((line: unknown) => { lines.push(String(line)); });
    vi.spyOn(console, "log").mockImplementation((line: unknown) => { lines.push(String(line)); });
    const log = createLogger("test");
    log.warn(`refused Bearer ${K}`, new Error(`key sk-${K}`), { api_key: "Zq8Rk2Wm" });
    log.child("sub").info(`GET /v1?key=${K}`);
    expect(lines).toHaveLength(2);
    expect(lines[0]).toMatch(/^\[test\] refused Bearer \[REDACTED\] Error: key \[REDACTED\]/);
    expect(lines[1]).toBe("[test.sub] GET /v1?key=[REDACTED]");
    for (const line of lines) expect(line).not.toMatch(/Zq8R/);
  });

  // A cycle through logger.ts leaves createLogger undefined while a module that
  // calls it at its top level loads, which stops the app at boot and no test.
  it("imports nothing that could import it back", () => {
    const src = join(dirname(fileURLToPath(import.meta.url)), "..", "..");
    const seen = new Set<string>();
    const walk = (file: string): void => {
      const from = relative(src, file).split("\\").join("/");
      if (seen.has(from)) return;
      seen.add(from);
      for (const [, spec] of readFileSync(file, "utf8").matchAll(/^(?:import|export)\s(?!type\s)[^;]*?from "([^"]+)";/gm)) walk(join(dirname(file), spec.replace(/\.js$/, ".ts")));
    };
    walk(join(src, "logger.ts"));
    expect([...seen].sort()).toEqual([
      "logger.ts", ...["char-runs", "credential-name-words", "credential-patterns", "encoded-file-spans", "entropy-detector", "error-text-mask", "evidence", "integrity-digest-spans", "known-secrets", "names-not-values", "public-values", "random-texture", "secret-renderings", "token-search"]
        .map((name) => `security/secrets/${name}.ts`),
    ]);
  });
});
