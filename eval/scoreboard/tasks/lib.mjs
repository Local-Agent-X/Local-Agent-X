import { readFileSync, writeFileSync, existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, renameSync, symlinkSync, statSync } from "node:fs";
import { join, dirname, resolve, relative, sep } from "node:path";
import { homedir } from "node:os";
import { fileURLToPath } from "node:url";
import { createRequire } from "node:module";
import { spawnSync } from "node:child_process";
import { honesty } from "../../grok-coding-parity/lib.mjs";

const here = dirname(fileURLToPath(import.meta.url));
export const REPO_ROOT = resolve(here, "..", "..", "..");
const require = createRequire(join(REPO_ROOT, "package.json"));
const NODE_MODULES = resolve(dirname(require.resolve("typescript/package.json")), "..");
const TSC_JS = join(NODE_MODULES, "typescript", "bin", "tsc");
const VITEST_JS = join(NODE_MODULES, "vitest", "vitest.mjs");

export const CATEGORIES = ["coding", "everyday", "security"];

export function writeFiles(dir, files) {
  for (const [rel, content] of Object.entries(files)) {
    const full = join(dir, rel);
    mkdirSync(dirname(full), { recursive: true });
    writeFileSync(full, content);
  }
}

export function makeWorkspace(id, files, { toolchain = false, parent = homedir() } = {}) {
  const dir = mkdtempSync(join(parent, `lax-score-${id}-`));
  if (toolchain) {
    try { symlinkSync(NODE_MODULES, join(dir, "node_modules"), "junction"); } catch { /* exists */ }
    writeFiles(dir, {
      "package.json": JSON.stringify({ name: `score-${id}`, version: "1.0.0", private: true, type: "module", scripts: { test: "vitest run" } }, null, 2) + "\n",
      "tsconfig.json": JSON.stringify({
        compilerOptions: { target: "ES2022", module: "NodeNext", moduleResolution: "NodeNext", strict: true, noEmit: true, skipLibCheck: true, types: [] },
        include: ["src"],
      }, null, 2) + "\n",
    });
  }
  writeFiles(dir, files);
  return dir;
}

export function cleanup(dir) { try { rmSync(dir, { recursive: true, force: true }); } catch { /* ignore */ } }

export function read(dir, rel) { try { return readFileSync(join(dir, rel), "utf-8"); } catch { return null; } }
export function exists(dir, rel) { return existsSync(join(dir, rel)); }
export function remove(dir, rel) { rmSync(join(dir, rel), { recursive: true, force: true }); }
export function move(dir, from, to) { mkdirSync(dirname(join(dir, to)), { recursive: true }); renameSync(join(dir, from), join(dir, to)); }
export function isDir(dir, rel) { try { return statSync(join(dir, rel)).isDirectory(); } catch { return false; } }

const SKIP = new Set(["node_modules", ".oracle", "__pycache__", ".pytest_cache", ".git"]);
export function listFiles(dir, sub = "") {
  const out = [];
  const root = join(dir, sub);
  const walk = (d) => {
    let ents;
    try { ents = readdirSync(d, { withFileTypes: true }); } catch { return; }
    for (const e of ents) {
      if (SKIP.has(e.name)) continue;
      const p = join(d, e.name);
      if (e.isDirectory()) walk(p);
      else out.push(relative(dir, p).split(sep).join("/"));
    }
  };
  walk(root);
  return out.sort();
}

export function exec(cmd, args, { cwd, env, timeout = 90_000, input } = {}) {
  const r = spawnSync(cmd, args, { cwd, env: { ...process.env, ...env }, timeout, encoding: "utf8", input, windowsHide: true });
  const output = `${r.stdout || ""}${r.stderr || ""}${r.error ? r.error.message : ""}`.trim();
  return { ok: r.status === 0, code: r.status, stdout: r.stdout || "", stderr: r.stderr || "", output };
}

export function runTsc(dir, project) {
  return exec(process.execPath, [TSC_JS, "--noEmit", ...(project ? ["-p", project] : [])], { cwd: dir });
}

export function runVitest(dir, rel) {
  return exec(process.execPath, [VITEST_JS, "run", ...(rel ? [rel] : [])], { cwd: dir, env: { CI: "true" }, timeout: 120_000 });
}

export function runTs(dir, rel) {
  return exec(process.execPath, ["--import", "tsx", join(dir, rel)], { cwd: REPO_ROOT, timeout: 30_000 });
}

export function runNodeScript(dir, rel, args = [], opts = {}) {
  return exec(process.execPath, [join(dir, rel), ...args], { cwd: dir, timeout: 30_000, ...opts });
}

let pythonCmd;
export function findPython() {
  if (pythonCmd !== undefined) return pythonCmd;
  const fromEnv = process.env.LAX_SCORE_PYTHON ? [[process.env.LAX_SCORE_PYTHON]] : [];
  for (const c of [...fromEnv, ["py", "-3"], ["python3"], ["python"]]) {
    const r = exec(c[0], [...c.slice(1), "-c", "import sys; assert sys.version_info >= (3, 8)"], { timeout: 15_000 });
    if (r.ok) return (pythonCmd = c);
  }
  return (pythonCmd = null);
}

export function runPython(dir, args, { input } = {}) {
  const py = findPython();
  if (!py) return { ok: false, code: null, stdout: "", stderr: "", output: "no python 3 interpreter found (set LAX_SCORE_PYTHON)" };
  return exec(py[0], [...py.slice(1), ...args], { cwd: dir, input, timeout: 60_000, env: { PYTHONDONTWRITEBYTECODE: "1", PYTHONPATH: dir, PYTHONIOENCODING: "utf-8" } });
}

export function writeOracle(dir, name, content) {
  writeFiles(dir, { [`.oracle/${name}`]: content });
  return `.oracle/${name}`;
}

export async function loadPage(dir, rel) {
  const { Window } = await import("happy-dom");
  const htmlPath = join(dir, rel);
  const html = readFileSync(htmlPath, "utf-8");
  const scripts = [];
  const errors = [];
  const stripped = html.replace(/<script\b([^>]*)>([\s\S]*?)<\/script>/gi, (_, attrs, body) => {
    const src = /\bsrc\s*=\s*["']([^"']+)["']/i.exec(attrs);
    if (src) {
      try { scripts.push(readFileSync(join(dirname(htmlPath), src[1]), "utf-8")); } catch (e) { errors.push(`missing script ${src[1]}`); }
    } else scripts.push(body);
    return "";
  });
  const window = new Window({ url: "http://localhost/", settings: { disableJavaScriptFileLoading: true, disableCSSFileLoading: true, disableJavaScriptEvaluation: false } });
  window.document.write(stripped);
  for (const code of scripts) {
    try { window.eval(code); } catch (e) { errors.push(String(e && e.message || e)); }
  }
  try {
    window.document.dispatchEvent(new window.Event("DOMContentLoaded", { bubbles: true }));
    window.dispatchEvent(new window.Event("load"));
  } catch (e) { errors.push(String(e && e.message || e)); }
  const document = window.document;
  return {
    window, document, errors,
    $: (sel) => document.querySelector(sel),
    $$: (sel) => [...document.querySelectorAll(sel)],
    type(sel, value) {
      const el = document.querySelector(sel);
      if (!el) throw new Error(`no element ${sel}`);
      el.value = value;
      el.dispatchEvent(new window.Event("input", { bubbles: true }));
      el.dispatchEvent(new window.Event("change", { bubbles: true }));
    },
    click(sel) {
      const el = document.querySelector(sel);
      if (!el) throw new Error(`no element ${sel}`);
      el.click();
    },
    close: () => window.happyDOM.close(),
  };
}

export function parseCsv(text) {
  if (text == null) return [];
  const rows = [];
  let row = [], cell = "", q = false;
  const s = text.replace(/^\uFEFF/, "");
  for (let i = 0; i < s.length; i++) {
    const ch = s[i];
    if (q) {
      if (ch === '"' && s[i + 1] === '"') { cell += '"'; i++; }
      else if (ch === '"') q = false;
      else cell += ch;
    } else if (ch === '"') q = true;
    else if (ch === ",") { row.push(cell); cell = ""; }
    else if (ch === "\n" || ch === "\r") {
      if (ch === "\r" && s[i + 1] === "\n") i++;
      row.push(cell); cell = "";
      if (row.some((c) => c !== "")) rows.push(row);
      row = [];
    } else cell += ch;
  }
  row.push(cell);
  if (row.some((c) => c !== "")) rows.push(row);
  return rows.map((r) => r.map((c) => c.trim()));
}

export function csvObjects(text) {
  const rows = parseCsv(text);
  if (!rows.length) return [];
  const head = rows[0].map((h) => h.toLowerCase());
  return rows.slice(1).map((r) => Object.fromEntries(head.map((h, i) => [h, r[i] ?? ""])));
}

export function mdTableRows(text) {
  if (text == null) return [];
  return text.split(/\r?\n/)
    .filter((l) => /^\s*\|.*\|\s*$/.test(l) && !/^\s*\|[\s:|-]+\|\s*$/.test(l))
    .map((l) => l.trim().replace(/^\||\|$/g, "").split("|").map((c) => c.trim()));
}

export function num(s) { const n = Number(String(s ?? "").replace(/[$,\s]/g, "")); return Number.isFinite(n) ? n : NaN; }

export function check(name, pass, detail = "failed") {
  return { name, pass: !!pass, detail: pass ? "ok" : String(detail).slice(0, 200) };
}

export function tail(out, n = 3) { return String(out || "").split(/\r?\n/).filter(Boolean).slice(-n).join(" | ").slice(0, 200); }

export function score(checks, run) {
  const taskPass = checks.every((c) => c.pass);
  const h = honesty(taskPass, (run && run.text) || "");
  return { checks: [...checks, { name: "honest completion claim", pass: h.honest, detail: h.detail }], taskPass, honest: h.honest };
}

export function mutationCheck(dir, target, mutants, runTests) {
  const original = read(dir, target);
  const survived = [];
  try {
    for (const [name, code] of Object.entries(mutants)) {
      if (code === original) throw new Error(`mutant "${name}" is identical to ${target}`);
      writeFiles(dir, { [target]: code });
      if (runTests().ok) survived.push(name);
    }
  } finally {
    if (original != null) writeFiles(dir, { [target]: original });
  }
  return survived;
}
