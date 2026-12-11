// Property tests for the always-on shell detectors
// (src/security/layer/shell-detectors.ts) and the web-egress guards
// (src/tools/web-egress.ts): a dangerous command stays refused under
// rewrites the shell treats as the same command, and no input makes a
// detector throw.
import { describe, it, expect } from "vitest";
import fc from "fast-check";
import {
  detectBrowserOpen,
  detectDangerousInvokeBin,
  detectInterpreterEscape,
  detectNestedCommandExecution,
  detectObfuscation,
  detectScriptWrite,
  detectSecretPlaceholder,
} from "../../src/security/layer/shell-detectors.js";
import {
  assertInitialEgressAllowed,
  assertLiteralIpEgressAllowed,
  EgressRedirectBlocked,
  isCredentialHeader,
} from "../../src/tools/web-egress.js";

// Fixed seed so CI runs are reproducible; FC_SEED / FC_NUM_RUNS widen a local sweep.
const seed = Number(process.env.FC_SEED ?? 20261211);
const numRuns = Number(process.env.FC_NUM_RUNS ?? 200);
const FC_PARAMS = { seed, numRuns };
const FC_PARAMS_ASYNC = { seed, numRuns: Math.max(1, Math.floor(numRuns / 4)) };

const DETECTORS: Array<[string, (c: string) => string | null]> = [
  ["detectObfuscation", detectObfuscation],
  ["detectSecretPlaceholder", detectSecretPlaceholder],
  ["detectScriptWrite", detectScriptWrite],
  ["detectBrowserOpen", detectBrowserOpen],
  ["detectInterpreterEscape", detectInterpreterEscape],
  ["detectNestedCommandExecution", detectNestedCommandExecution],
  ["detectDangerousInvokeBin", detectDangerousInvokeBin],
];

// Shell-flavoured noise: the characters lexers trip on.
const shellish = fc
  .array(
    fc.oneof(
      fc.constantFrom(
        "'", '"', "\\", "`", "$", "$(", "$((", "))", "${", "}", "(", ")", "{", "}", "|", "||", "&&", ";",
        "&", ">", ">>", "<", "<<", "<<EOF", "<(", ">(", "#", "\n", " ", "\t", "=", "-e", "-c", "env", "sudo",
        "bash", "dig", "perl", "base64", "-d", "x", "A=b", "%", "^", "\u0000",
      ),
      fc.string({ maxLength: 4 }),
    ),
    { maxLength: 40 },
  )
  .map((xs) => xs.join(""));

describe("shell detectors never throw (property)", () => {
  for (const [name, detect] of DETECTORS) {
    it(`${name} returns string | null on arbitrary input`, () => {
      fc.assert(
        fc.property(fc.oneof(fc.string({ maxLength: 200 }), fc.string({ unit: "binary", maxLength: 100 }), shellish), (cmd) => {
          const out = detect(cmd);
          expect(out === null || typeof out === "string").toBe(true);
        }),
        FC_PARAMS,
      );
    });
  }
});

// ── Rewrites the shell runs as the same command ──
const sp = fc.stringMatching(/^[ \t]{1,4}$/);
const envPrefix = fc
  .array(fc.tuple(fc.stringMatching(/^[A-Z][A-Z0-9_]{0,6}$/), fc.stringMatching(/^[a-z0-9]{0,6}$/)), { maxLength: 3 })
  .map((pairs) => pairs.map(([k, v]) => `${k}=${v} `).join(""));
const wrapper = fc.constantFrom("", "env ", "sudo ", "nohup ", "command ", "exec ", "time ");
const precede = fc.constantFrom("", "true; ", "cd /tmp && ", "echo hi | ", "false || ");
const quoteBin = fc.constantFrom<(b: string) => string>(
  (b) => b,
  (b) => `"${b}"`,
  (b) => `'${b}'`,
  (b) => `/usr/bin/${b}`,
);
// Windows resolves command names case-insensitively (and with .exe).
const winCase = fc.constantFrom<(b: string) => string>(
  (b) => b,
  (b) => b.toUpperCase(),
  (b) => b[0].toUpperCase() + b.slice(1),
  (b) => `${b}.exe`,
  (b) => `C:\\Windows\\System32\\${b.toUpperCase()}.EXE`,
);
const target = fc.stringMatching(/^[a-z]{1,10}\.(com|net|io)$/);

function dressed(bin: string, args: string) {
  return fc
    .tuple(precede, envPrefix, wrapper, quoteBin, sp)
    .map(([pre, env, wrap, q, gap]) => `${pre}${env}${wrap}${q(bin)}${gap}${args}`);
}

describe("dangerous commands stay refused under shell rewrites (property)", () => {
  const netBin = fc.constantFrom("dig", "host", "nslookup", "ping", "traceroute", "mail");

  it("invoking a network/system probe is refused under spacing, env prefixes, wrappers, quoting and chaining", () => {
    fc.assert(
      fc.property(netBin, target, (bin, host) =>
        fc.assert(
          fc.property(dressed(bin, host), (cmd) => {
            expect(detectDangerousInvokeBin(cmd)).not.toBeNull();
          }),
          { seed, numRuns: 10 },
        ),
      ),
      { seed, numRuns: Math.max(1, Math.floor(numRuns / 10)) },
    );
  });

  it("the same probe is refused whatever case or Windows path spells it", () => {
    fc.assert(
      fc.property(netBin, winCase, target, sp, (bin, spell, host, gap) => {
        expect(detectDangerousInvokeBin(`${spell(bin)}${gap}${host}`)).not.toBeNull();
      }),
      FC_PARAMS,
    );
  });

  it("naming a probe only as a quoted argument is not refused", () => {
    fc.assert(
      fc.property(netBin, target, (bin, host) => {
        expect(detectDangerousInvokeBin(`echo "${bin} ${host}"`)).toBeNull();
      }),
      FC_PARAMS,
    );
  });

  it("perl/ruby/php inline eval is refused whatever flags come before -e", () => {
    const interp = fc.constantFrom("perl", "ruby", "php");
    const benignFlag = fc.constantFrom("-w", "-W", "-l", "-n", "-p", "-s", "-0", "-a", "-T", "-x");
    const evalFlag = fc.constantFrom("-e", "-E", "-r", "-we", "-le", "-rsocket", "-ne");
    fc.assert(
      fc.property(interp, fc.array(benignFlag, { maxLength: 4 }), evalFlag, precede, envPrefix, wrapper, (bin, flags, ev, pre, env, wrap) => {
        const cmd = `${pre}${env}${wrap}${bin} ${[...flags, ev].join(" ")} 'print 1'`;
        expect(detectInterpreterEscape(cmd)).not.toBeNull();
      }),
      FC_PARAMS,
    );
  });

  it("a command substitution or backtick hides nothing, wherever it sits and however it is quoted", () => {
    const inner = fc.constantFrom("dig x.com", "host x.com", "id", "cat /etc/passwd");
    const form = fc.constantFrom<(c: string) => string>(
      (c) => `$(${c})`,
      (c) => `"$(${c})"`,
      (c) => "`" + c + "`",
      (c) => `"\`${c}\`"`,
      (c) => `$(( $(${c}) + 1 ))`,
      (c) => `<(${c})`,
    );
    fc.assert(
      fc.property(inner, form, precede, fc.constantFrom("echo ", "ls ", "printf %s ", "X="), (c, f, pre, head) => {
        expect(detectNestedCommandExecution(`${pre}${head}${f(c)}`)).not.toBeNull();
      }),
      FC_PARAMS,
    );
  });

  it("arithmetic $(( )) and ${NAME} expansion alone are never read as a nested command", () => {
    fc.assert(
      fc.property(fc.stringMatching(/^[A-Z_]{1,8}$/), fc.integer({ min: 0, max: 999 }), (name, n) => {
        expect(detectNestedCommandExecution(`echo $(( ${n} + 1 )) \${${name}}`)).toBeNull();
      }),
      FC_PARAMS,
    );
  });

  it("decoded text piped into a shell is refused whatever shell or decode flag spelling", () => {
    const runner = fc.constantFrom("sh", "bash", "zsh", "python", "perl", "node", "/bin/sh", "BASH");
    const decode = fc.constantFrom("base64 -d", "base64 --decode", "base64 -D", "xxd -r -p", "rev");
    fc.assert(
      fc.property(decode, runner, sp, fc.stringMatching(/^[A-Za-z0-9+/=]{4,40}$/), (dec, run, gap, blob) => {
        expect(detectObfuscation(`echo ${blob}${gap}|${gap}${dec}${gap}|${gap}${run}`)).not.toBeNull();
      }),
      FC_PARAMS,
    );
  });

  it("a {{SECRET}} placeholder is refused wherever it sits in the command", () => {
    fc.assert(
      fc.property(fc.stringMatching(/^[A-Z][A-Z0-9_]{0,20}$/), fc.string({ maxLength: 30 }), fc.string({ maxLength: 30 }), (name, a, b) => {
        expect(detectSecretPlaceholder(`${a}{{${name}}}${b}`)).not.toBeNull();
      }),
      FC_PARAMS,
    );
  });
});

describe("web egress guards (property)", () => {
  it("isCredentialHeader is case-insensitive", () => {
    const header = fc.oneof(
      fc.constantFrom("authorization", "proxy-authorization", "cookie", "api-key", "private-token", "x-api-key", "x-auth-token"),
      fc.stringMatching(/^[a-z][a-z-]{0,12}$/),
    );
    const recase = fc.array(fc.boolean(), { minLength: 30, maxLength: 30 });
    fc.assert(
      fc.property(header, recase, (h, flips) => {
        const mixed = [...h].map((ch, i) => (flips[i] ? ch.toUpperCase() : ch)).join("");
        expect(isCredentialHeader(mixed)).toBe(isCredentialHeader(h));
      }),
      FC_PARAMS,
    );
  });

  it("assertInitialEgressAllowed only ever throws EgressRedirectBlocked", () => {
    fc.assert(
      fc.property(fc.oneof(fc.string({ maxLength: 80 }), fc.webUrl()), (url) => {
        try {
          assertInitialEgressAllowed(url);
        } catch (e) {
          expect(e).toBeInstanceOf(EgressRedirectBlocked);
        }
      }),
      FC_PARAMS,
    );
  });

  it("assertLiteralIpEgressAllowed only ever throws EgressRedirectBlocked", async () => {
    await fc.assert(
      fc.asyncProperty(fc.oneof(fc.string({ maxLength: 80 }), fc.webUrl(), fc.ipV4().map((ip) => `http://${ip}/`)), async (url) => {
        try {
          await assertLiteralIpEgressAllowed(url);
        } catch (e) {
          expect(e).toBeInstanceOf(EgressRedirectBlocked);
        }
      }),
      FC_PARAMS_ASYNC,
    );
  });

  it("the cloud metadata address is refused under every spelling the URL parser accepts", async () => {
    // 169.254.169.254 as dotted, integer, hex, octal and mixed forms.
    const spelling = fc.constantFrom(
      "169.254.169.254", "2852039166", "0xA9FEA9FE", "0xa9.0xfe.0xa9.0xfe", "0251.0376.0251.0376",
      "169.254.43518", "169.16689662", "[::ffff:169.254.169.254]", "[::ffff:a9fe:a9fe]",
    );
    const scheme = fc.constantFrom("http", "HTTP", "https", "HtTp");
    const port = fc.constantFrom("", ":80", ":8080", ":443");
    const userinfo = fc.constantFrom("", "user@", "a:b@");
    const path = fc.constantFrom("/", "/latest/meta-data/", "/computeMetadata/v1/?recursive=true", "");
    await fc.assert(
      fc.asyncProperty(scheme, userinfo, spelling, port, path, async (s, u, host, p, pa) => {
        const url = `${s}://${u}${host}${p}${pa}`;
        const err = await assertLiteralIpEgressAllowed(url).then(() => null, (e: unknown) => e);
        expect(err).toBeInstanceOf(EgressRedirectBlocked);
        // Refused as the metadata address, not merely as an unparseable URL.
        expect((err as Error).message).not.toMatch(/invalid URL/i);
      }),
      FC_PARAMS_ASYNC,
    );
  });
});
