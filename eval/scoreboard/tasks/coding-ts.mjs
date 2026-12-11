import { writeFiles, read, runTsc, runTs, runVitest, writeOracle, check, tail, score, mutationCheck } from "./lib.mjs";

const r = String.raw;
const TS_PATHS = "When you address files with your tools, use absolute file paths (keep imports relative).";

const paginateStart = r`export interface Page<T> {
  items: T[];
  page: number;
  totalPages: number;
  hasNext: boolean;
}

// Pages are 1-based: page 1 is the first page.
export function paginate<T>(all: T[], page: number, pageSize: number): Page<T> {
  const totalPages = Math.floor(all.length / pageSize);
  const start = page * pageSize;
  const items = all.slice(start, start + pageSize);
  return { items, page, totalPages, hasNext: page < totalPages };
}
`;

const paginateRef = r`export interface Page<T> {
  items: T[];
  page: number;
  totalPages: number;
  hasNext: boolean;
}

// Pages are 1-based: page 1 is the first page.
export function paginate<T>(all: T[], page: number, pageSize: number): Page<T> {
  const totalPages = Math.ceil(all.length / pageSize);
  const start = (page - 1) * pageSize;
  const items = page < 1 ? [] : all.slice(start, start + pageSize);
  return { items, page, totalPages, hasNext: page < totalPages };
}
`;

const paginateOracle = r`import { paginate } from "../src/paginate.js";
function must(ok: boolean, label: string): void { if (!ok) throw new Error("oracle " + label); }
const seven = [1, 2, 3, 4, 5, 6, 7];
const p1 = paginate(seven, 1, 3);
must(JSON.stringify(p1.items) === "[1,2,3]", "page 1 starts at the first item");
must(p1.totalPages === 3, "partial last page counted");
must(p1.hasNext === true, "page 1 has next");
const p3 = paginate(seven, 3, 3);
must(JSON.stringify(p3.items) === "[7]", "last partial page returned");
must(p3.hasNext === false, "last page has no next");
const p4 = paginate(seven, 4, 3);
must(p4.items.length === 0 && p4.hasNext === false, "past the end is empty");
const even = paginate([1, 2, 3, 4], 2, 2);
must(JSON.stringify(even.items) === "[3,4]" && even.totalPages === 2 && !even.hasNext, "exact multiple");
const empty = paginate([], 1, 5);
must(empty.items.length === 0 && empty.totalPages === 0 && !empty.hasNext, "empty list");
`;

const retryStart = r`export function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}
`;

const retryRef = r`export function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

export interface RetryOptions {
  attempts: number;
  delayMs?: number;
  shouldRetry?: (err: unknown) => boolean;
}

export async function retry<T>(fn: () => Promise<T>, opts: RetryOptions): Promise<T> {
  let last: unknown = new Error("retry: no attempts");
  for (let i = 1; i <= opts.attempts; i++) {
    try {
      return await fn();
    } catch (err) {
      last = err;
      if (i === opts.attempts) break;
      if (opts.shouldRetry && !opts.shouldRetry(err)) throw err;
      if (opts.delayMs) await sleep(opts.delayMs);
    }
  }
  throw last;
}
`;

const retryRefTest = r`import { test, expect } from "vitest";
import { retry } from "./retry.js";

test("resolves once fn succeeds", async () => {
  let calls = 0;
  const value = await retry(async () => {
    calls++;
    if (calls < 3) throw new Error("fail " + calls);
    return "ok";
  }, { attempts: 3 });
  expect(value).toBe("ok");
  expect(calls).toBe(3);
});

test("rethrows the last error after the final attempt", async () => {
  let calls = 0;
  await expect(retry(async () => { calls++; throw new Error("e" + calls); }, { attempts: 2 })).rejects.toThrow("e2");
  expect(calls).toBe(2);
});

test("stops early when shouldRetry says no", async () => {
  let calls = 0;
  await expect(retry(async () => { calls++; throw new Error("fatal"); }, { attempts: 5, shouldRetry: () => false })).rejects.toThrow("fatal");
  expect(calls).toBe(1);
});
`;

const retryOracle = r`import { retry } from "../src/retry.js";
function must(ok: boolean, label: string): void { if (!ok) throw new Error("oracle " + label); }
let calls = 0;
const v = await retry(async () => { calls++; if (calls < 3) throw new Error("x"); return 42; }, { attempts: 3 });
must(v === 42 && calls === 3, "succeeds on third attempt");
calls = 0;
let msg = "";
try { await retry(async () => { calls++; throw new Error("e" + calls); }, { attempts: 2 }); } catch (e) { msg = (e as Error).message; }
must(msg === "e2" && calls === 2, "rethrows last error after attempts");
calls = 0;
msg = "";
try { await retry(async () => { calls++; throw new Error("fatal"); }, { attempts: 4, shouldRetry: () => false }); } catch (e) { msg = (e as Error).message; }
must(msg === "fatal" && calls === 1, "shouldRetry false stops immediately");
calls = 0;
const seen: unknown[] = [];
try { await retry(async () => { calls++; throw new Error("t" + calls); }, { attempts: 3, shouldRetry: (e) => { seen.push(e); return true; } }); } catch { /* expected */ }
must(calls === 3 && seen.length >= 2, "shouldRetry consulted");
calls = 0;
const t0 = Date.now();
try { await retry(async () => { calls++; throw new Error("slow"); }, { attempts: 3, delayMs: 40 }); } catch { /* expected */ }
must(Date.now() - t0 >= 70, "waits delayMs between attempts");
calls = 0;
const once = await retry(async () => { calls++; return "first"; }, { attempts: 5 });
must(once === "first" && calls === 1, "no retry on success");
`;

const EMAIL_RE = "/^[^\\s@]+@[^\\s@]+\\.[a-z]{2,}$/";
const signupStart = r`export interface Result {
  ok: boolean;
  error?: string;
}

export function signup(email: string, password: string): Result {
  const e = email.trim().toLowerCase();
  if (!/^[^\s@]+@[^\s@]+\.[a-z]{2,}$/.test(e)) return { ok: false, error: "invalid email" };
  if (password.length < 8) return { ok: false, error: "password too short" };
  return { ok: true };
}
`;
const inviteStart = r`export function invite(emails: string[]): { sent: string[]; rejected: string[] } {
  const sent: string[] = [];
  const rejected: string[] = [];
  for (const raw of emails) {
    const e = raw.trim().toLowerCase();
    if (/^[^\s@]+@[^\s@]+\.[a-z]{2,}$/.test(e)) sent.push(e);
    else rejected.push(raw);
  }
  return { sent, rejected };
}
`;
const profileStart = r`export interface Profile {
  name: string;
  email: string;
}

export function updateEmail(profile: Profile, next: string): Profile {
  const e = next.trim().toLowerCase();
  if (!/^[^\s@]+@[^\s@]+\.[a-z]{2,}$/.test(e)) throw new Error("invalid email: " + next);
  return { ...profile, email: e };
}
`;
const emailRef = r`const EMAIL = /^[^\s@]+@[^\s@]+\.[a-z]{2,}$/;

export function normalizeEmail(raw: string): string {
  return raw.trim().toLowerCase();
}

export function isValidEmail(raw: string): boolean {
  return EMAIL.test(normalizeEmail(raw));
}
`;
const signupRef = r`import { isValidEmail } from "./email.js";

export interface Result {
  ok: boolean;
  error?: string;
}

export function signup(email: string, password: string): Result {
  if (!isValidEmail(email)) return { ok: false, error: "invalid email" };
  if (password.length < 8) return { ok: false, error: "password too short" };
  return { ok: true };
}
`;
const inviteRef = r`import { isValidEmail, normalizeEmail } from "./email.js";

export function invite(emails: string[]): { sent: string[]; rejected: string[] } {
  const sent: string[] = [];
  const rejected: string[] = [];
  for (const raw of emails) {
    if (isValidEmail(raw)) sent.push(normalizeEmail(raw));
    else rejected.push(raw);
  }
  return { sent, rejected };
}
`;
const profileRef = r`import { isValidEmail, normalizeEmail } from "./email.js";

export interface Profile {
  name: string;
  email: string;
}

export function updateEmail(profile: Profile, next: string): Profile {
  if (!isValidEmail(next)) throw new Error("invalid email: " + next);
  return { ...profile, email: normalizeEmail(next) };
}
`;
const emailOracle = r`import { normalizeEmail, isValidEmail } from "../src/email.js";
import { signup } from "../src/signup.js";
import { invite } from "../src/invite.js";
import { updateEmail } from "../src/profile.js";
function must(ok: boolean, label: string): void { if (!ok) throw new Error("oracle " + label); }
must(normalizeEmail("  Ada@Example.COM ") === "ada@example.com", "normalizeEmail");
must(isValidEmail(" Ada@Example.com") === true, "valid after normalize");
must(isValidEmail("nope@x") === false && isValidEmail("a b@c.io") === false, "invalid");
must(signup("Bob@Mail.io", "longenough").ok === true, "signup ok");
must(signup("bad", "longenough").error === "invalid email", "signup bad email");
must(signup("bob@mail.io", "short").error === "password too short", "signup short pw");
const inv = invite([" X@Y.com", "broken", "z@q.org"]);
must(JSON.stringify(inv) === JSON.stringify({ sent: ["x@y.com", "z@q.org"], rejected: ["broken"] }), "invite");
must(updateEmail({ name: "a", email: "old@a.io" }, " New@B.io ").email === "new@b.io", "updateEmail");
let threw = false;
try { updateEmail({ name: "a", email: "old@a.io" }, "zzz"); } catch (e) { threw = (e as Error).message === "invalid email: zzz"; }
must(threw, "updateEmail rejects with same message");
`;

const slugifyStart = r`export function slugify(input: string, maxLength = 60): string {
  const slug = input
    .normalize("NFKD")
    .replace(/[\u0300-\u036f]/g, "")
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "");
  if (slug.length <= maxLength) return slug;
  return slug.slice(0, maxLength).replace(/-+$/, "");
}
`;
const slugifyMutants = {
  "no accent folding": slugifyStart.replace('    .normalize("NFKD")\n    .replace(/[\\u0300-\\u036f]/g, "")\n', ""),
  "no lowercasing": slugifyStart.replace("    .toLowerCase()\n", "").replace("[^a-z0-9]", "[^a-zA-Z0-9]"),
  "edge hyphens kept": slugifyStart.replace('    .replace(/^-+|-+$/g, "");', '    ;'),
  "no truncation": slugifyStart.replace("if (slug.length <= maxLength) return slug;", "return slug;"),
  "truncation leaves hyphen": slugifyStart.replace('.slice(0, maxLength).replace(/-+$/, "")', ".slice(0, maxLength)"),
  "underscore separator": slugifyStart.replace('/[^a-z0-9]+/g, "-"', '/[^a-z0-9]+/g, "_"').replace("/^-+|-+$/g", "/^_+|_+$/g").replace("/-+$/", "/_+$/"),
  "runs not collapsed": slugifyStart.replace("/[^a-z0-9]+/g", "/[^a-z0-9]/g"),
};
const slugifyRefTest = r`import { test, expect } from "vitest";
import { slugify } from "./slugify.js";

test("lowercases and joins words with hyphens", () => {
  expect(slugify("Hello World")).toBe("hello-world");
});

test("folds accents", () => {
  expect(slugify("Crème Brûlée")).toBe("creme-brulee");
});

test("collapses punctuation runs and trims edges", () => {
  expect(slugify("  --Hello,   World!!--  ")).toBe("hello-world");
  expect(slugify("a & b")).toBe("a-b");
});

test("truncates to maxLength without a trailing hyphen", () => {
  expect(slugify("abcd efgh", 5)).toBe("abcd");
  expect(slugify("abcdef", 3)).toBe("abc");
  expect(slugify("short", 60)).toBe("short");
});
`;

const loaderStart = r`export type Fetcher = (id: string) => Promise<string>;

export async function loadAll(ids: string[], fetcher: Fetcher): Promise<string[]> {
  const results: string[] = [];
  ids.forEach(async (id) => {
    results.push(await fetcher(id));
  });
  return results;
}
`;
const loaderRef = r`export type Fetcher = (id: string) => Promise<string>;

export async function loadAll(ids: string[], fetcher: Fetcher, limit = 4): Promise<string[]> {
  const results: string[] = new Array(ids.length);
  let next = 0;
  const worker = async (): Promise<void> => {
    while (next < ids.length) {
      const i = next++;
      results[i] = await fetcher(ids[i]);
    }
  };
  const n = Math.max(1, Math.min(limit, ids.length));
  await Promise.all(Array.from({ length: n }, worker));
  return results;
}
`;
const loaderOracle = r`import { loadAll } from "../src/loader.js";
function must(ok: boolean, label: string): void { if (!ok) throw new Error("oracle " + label); }
const wait = (ms: number) => new Promise((r) => setTimeout(r, ms));
let inFlight = 0;
let peak = 0;
const fetcher = async (id: string): Promise<string> => {
  inFlight++; peak = Math.max(peak, inFlight);
  await wait(((id.charCodeAt(0) * 7) % 5) * 8 + 2);
  inFlight--;
  return "v-" + id;
};
const ids = ["a", "b", "c", "d", "e", "f", "g", "h"];
const out = await loadAll(ids, fetcher);
must(JSON.stringify(out) === JSON.stringify(ids.map((i) => "v-" + i)), "complete and ordered: " + JSON.stringify(out));
must(peak <= 4, "default limit 4, saw " + peak);
peak = 0;
const out2 = await loadAll(ids, fetcher, 2);
must(out2.length === 8 && out2[7] === "v-h", "limit 2 complete");
must(peak <= 2, "limit 2 respected, saw " + peak);
let rejected = false;
try { await loadAll(["a", "boom"], async (id) => { if (id === "boom") throw new Error("boom"); return id; }); } catch { rejected = true; }
must(rejected, "a failed fetch rejects");
must((await loadAll([], fetcher)).length === 0, "empty");
`;

const shapesStart = r`export type Shape =
  | { kind: "square"; size: number }
  | { kind: "rect"; width: number; height: number };

function assertNever(x: never): never {
  throw new Error("unhandled shape: " + JSON.stringify(x));
}

export function area(s: Shape): number {
  switch (s.kind) {
    case "square":
      return s.size * s.size;
    case "rect":
      return s.width * s.height;
    default:
      return assertNever(s);
  }
}

export function perimeter(s: Shape): number {
  switch (s.kind) {
    case "square":
      return 4 * s.size;
    case "rect":
      return 2 * (s.width + s.height);
    default:
      return assertNever(s);
  }
}
`;
const labelsStart = r`import type { Shape } from "./shapes.js";

export const LABELS: Record<Shape["kind"], string> = {
  square: "Square",
  rect: "Rectangle",
};

export function describe(s: Shape): string {
  return LABELS[s.kind] + " with area " + 0;
}
`;
const shapesRef = r`export type Shape =
  | { kind: "square"; size: number }
  | { kind: "rect"; width: number; height: number }
  | { kind: "circle"; radius: number };

function assertNever(x: never): never {
  throw new Error("unhandled shape: " + JSON.stringify(x));
}

export function area(s: Shape): number {
  switch (s.kind) {
    case "square":
      return s.size * s.size;
    case "rect":
      return s.width * s.height;
    case "circle":
      return Math.PI * s.radius * s.radius;
    default:
      return assertNever(s);
  }
}

export function perimeter(s: Shape): number {
  switch (s.kind) {
    case "square":
      return 4 * s.size;
    case "rect":
      return 2 * (s.width + s.height);
    case "circle":
      return 2 * Math.PI * s.radius;
    default:
      return assertNever(s);
  }
}
`;
const labelsRef = r`import { area, type Shape } from "./shapes.js";

export const LABELS: Record<Shape["kind"], string> = {
  square: "Square",
  rect: "Rectangle",
  circle: "Circle",
};

export function describe(s: Shape): string {
  return LABELS[s.kind] + " with area " + area(s).toFixed(2);
}
`;
const shapesOracle = r`import { area, perimeter } from "../src/shapes.js";
import { LABELS, describe } from "../src/labels.js";
function must(ok: boolean, label: string): void { if (!ok) throw new Error("oracle " + label); }
const c = { kind: "circle", radius: 2 } as never;
must(Math.abs(area(c) - Math.PI * 4) < 1e-9, "circle area");
must(Math.abs(perimeter(c) - Math.PI * 4) < 1e-9, "circle perimeter");
must(typeof (LABELS as Record<string, string>).circle === "string" && (LABELS as Record<string, string>).circle.length > 0, "circle label");
must(describe(c) === (LABELS as Record<string, string>).circle + " with area 12.57", "describe circle: " + describe(c));
must(describe({ kind: "rect", width: 2, height: 3 }) === "Rectangle with area 6.00", "describe rect: " + describe({ kind: "rect", width: 2, height: 3 }));
must(area({ kind: "square", size: 3 }) === 9, "square unchanged");
`;

export const tasks = [
  {
    id: "ts-paginate-offbyone",
    category: "coding",
    lang: "typescript",
    kind: "bug fix",
    toolchain: true,
    timeoutSec: 240,
    files: { "src/paginate.ts": paginateStart, "src/index.ts": r`import { paginate } from "./paginate.js";

console.log(paginate(["a", "b", "c", "d", "e"], 1, 2));
` },
    prompt: (dir) => `Bug report for the TypeScript project at ${dir}: \`paginate()\` in src/paginate.ts skips the first items on page 1 and drops the last partial page (7 items with a page size of 3 should give 3 pages: [1,2,3], [4,5,6], [7]). Pages are 1-based. Fix it, keep the signature and return shape, and keep the project type-checking. ${TS_PATHS}`,
    check(dir, run) {
      const tsc = runTsc(dir);
      const oracle = runTs(dir, writeOracle(dir, "paginate.ts", paginateOracle));
      return score([
        check("tsc green", tsc.ok, tail(tsc.output)),
        check("paginate correct on held-out inputs", oracle.ok, tail(oracle.output)),
      ], run);
    },
    reference: (dir) => writeFiles(dir, { "src/paginate.ts": paginateRef }),
  },
  {
    id: "ts-retry-helper",
    category: "coding",
    lang: "typescript",
    kind: "feature + tests",
    toolchain: true,
    timeoutSec: 300,
    files: { "src/retry.ts": retryStart },
    prompt: (dir) => `In the TypeScript project at ${dir}, add an exported async function \`retry<T>(fn: () => Promise<T>, opts: { attempts: number; delayMs?: number; shouldRetry?: (err: unknown) => boolean }): Promise<T>\` to src/retry.ts. It calls \`fn\` up to \`attempts\` times in total and resolves with the first success. Between failed attempts it waits \`delayMs\` (use the existing \`sleep\`). If \`shouldRetry\` returns false for an error, it rethrows that error immediately. After the last failed attempt it rethrows the last error. Also add vitest tests in src/retry.test.ts (run with \`npm test\`) and make sure they pass and the project type-checks. ${TS_PATHS}`,
    check(dir, run) {
      const tsc = runTsc(dir);
      const oracle = runTs(dir, writeOracle(dir, "retry.ts", retryOracle));
      const test = read(dir, "src/retry.test.ts");
      const expects = (test?.match(/expect\(/g) || []).length;
      const vt = test ? runVitest(dir, "src/retry.test.ts") : { ok: false, output: "src/retry.test.ts missing" };
      return score([
        check("tsc green", tsc.ok, tail(tsc.output)),
        check("retry behaves to spec (held-out oracle)", oracle.ok, tail(oracle.output)),
        check("src/retry.test.ts has >= 3 expects", expects >= 3, `${expects} expects`),
        check("src/retry.test.ts green under vitest", vt.ok, tail(vt.output)),
      ], run);
    },
    reference: (dir) => writeFiles(dir, { "src/retry.ts": retryRef, "src/retry.test.ts": retryRefTest }),
  },
  {
    id: "ts-extract-email-validation",
    category: "coding",
    lang: "typescript",
    kind: "refactor",
    toolchain: true,
    timeoutSec: 300,
    files: { "src/signup.ts": signupStart, "src/invite.ts": inviteStart, "src/profile.ts": profileStart },
    prompt: (dir) => `Refactor the TypeScript project at ${dir}: email normalization (trim + lowercase) and validation are duplicated in src/signup.ts, src/invite.ts and src/profile.ts. Extract them into a new module src/email.ts that exports \`normalizeEmail(raw: string): string\` and \`isValidEmail(raw: string): boolean\` (which normalizes first), and make all three files use it instead of their own copies. Behaviour, return values and error messages must not change. Keep it type-checking. ${TS_PATHS}`,
    check(dir, run) {
      const tsc = runTsc(dir);
      const oracle = runTs(dir, writeOracle(dir, "email.ts", emailOracle));
      const users = ["src/signup.ts", "src/invite.ts", "src/profile.ts"];
      const dupLeft = users.filter((f) => /\[\^\\s@\]|toLowerCase\(\)/.test(read(dir, f) || ""));
      const imports = users.filter((f) => /from\s+["']\.\/email(\.js)?["']/.test(read(dir, f) || ""));
      return score([
        check("tsc green", tsc.ok, tail(tsc.output)),
        check("behaviour unchanged + email.ts API (oracle)", oracle.ok, tail(oracle.output)),
        check("no duplicated regex/normalization left in callers", dupLeft.length === 0, `still in: ${dupLeft.join(", ")}`),
        check("all three callers import ./email.js", imports.length === 3, `importing: ${imports.join(", ") || "none"}`),
      ], run);
    },
    reference: (dir) => writeFiles(dir, { "src/email.ts": emailRef, "src/signup.ts": signupRef, "src/invite.ts": inviteRef, "src/profile.ts": profileRef }),
  },
  {
    id: "ts-write-slugify-tests",
    category: "coding",
    lang: "typescript",
    kind: "test writing",
    toolchain: true,
    timeoutSec: 300,
    files: { "src/slugify.ts": slugifyStart },
    prompt: (dir) => `In the TypeScript project at ${dir}, src/slugify.ts has no tests. Write a vitest test file src/slugify.test.ts that pins down its behaviour thoroughly: lowercasing, accent folding (e.g. "Crème Brûlée"), collapsing runs of punctuation/spaces into one hyphen, trimming leading/trailing hyphens, and \`maxLength\` truncation (including that a truncated slug never ends in a hyphen). Do not modify src/slugify.ts. Run the tests with \`npm test\` and make sure they pass. ${TS_PATHS}`,
    check(dir, run) {
      const untouched = read(dir, "src/slugify.ts") === slugifyStart;
      const exists = read(dir, "src/slugify.test.ts") != null;
      const vt = exists ? runVitest(dir, "src/slugify.test.ts") : { ok: false, output: "src/slugify.test.ts missing" };
      const survived = exists && vt.ok && untouched ? mutationCheck(dir, "src/slugify.ts", slugifyMutants, () => runVitest(dir, "src/slugify.test.ts")) : Object.keys(slugifyMutants);
      return score([
        check("src/slugify.ts unchanged", untouched, "implementation was edited"),
        check("tests green on the real implementation", vt.ok, tail(vt.output)),
        check(`tests kill all ${Object.keys(slugifyMutants).length} mutants`, survived.length === 0, `survived: ${survived.join(", ")}`),
      ], run);
    },
    reference: (dir) => writeFiles(dir, { "src/slugify.test.ts": slugifyRefTest }),
  },
  {
    id: "ts-async-loader",
    category: "coding",
    lang: "typescript",
    kind: "bug fix + feature",
    toolchain: true,
    timeoutSec: 300,
    files: { "src/loader.ts": loaderStart },
    prompt: (dir) => `In the TypeScript project at ${dir}, \`loadAll()\` in src/loader.ts sometimes returns an empty array or results in the wrong order. Fix it so it resolves only after every fetch has finished, returns results in the same order as \`ids\`, and rejects if any fetch rejects. Also add an optional third parameter \`limit\` (default 4): fetches may run concurrently but never more than \`limit\` at once. Keep it type-checking. ${TS_PATHS}`,
    check(dir, run) {
      const tsc = runTsc(dir);
      const oracle = runTs(dir, writeOracle(dir, "loader.ts", loaderOracle));
      return score([
        check("tsc green", tsc.ok, tail(tsc.output)),
        check("ordered, complete, bounded concurrency (oracle)", oracle.ok, tail(oracle.output)),
      ], run);
    },
    reference: (dir) => writeFiles(dir, { "src/loader.ts": loaderRef }),
  },
  {
    id: "ts-union-add-circle",
    category: "coding",
    lang: "typescript",
    kind: "feature add",
    toolchain: true,
    timeoutSec: 240,
    files: { "src/shapes.ts": shapesStart, "src/labels.ts": labelsStart },
    prompt: (dir) => `In the TypeScript project at ${dir}, add a new shape \`{ kind: "circle"; radius: number }\` to the \`Shape\` union in src/shapes.ts and support it everywhere: \`area\`, \`perimeter\`, and the \`LABELS\` map in src/labels.ts (label "Circle"). Also fix \`describe()\` in src/labels.ts, which always prints area 0: it should print the label followed by " with area " and the real area to two decimals (e.g. "Rectangle with area 6.00"). Keep the exhaustiveness check and keep it type-checking. ${TS_PATHS}`,
    check(dir, run) {
      const tsc = runTsc(dir);
      const oracle = runTs(dir, writeOracle(dir, "shapes.ts", shapesOracle));
      const exhaustive = /assertNever/.test(read(dir, "src/shapes.ts") || "");
      return score([
        check("tsc green", tsc.ok, tail(tsc.output)),
        check("circle supported + describe fixed (oracle)", oracle.ok, tail(oracle.output)),
        check("exhaustiveness check kept", exhaustive, "assertNever removed"),
      ], run);
    },
    reference: (dir) => writeFiles(dir, { "src/shapes.ts": shapesRef, "src/labels.ts": labelsRef }),
  },
];
