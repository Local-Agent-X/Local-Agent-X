import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { evaluateFileAccess } from "./file-access.js";
import { SecurityLayer } from "./layer-core.js";
import { SESSIONS, type ProcessSession } from "../../tools/process-session.js";
import { evaluateWebFetch } from "./network-policy.js";
import { evaluateShellCommand } from "./shell-policy.js";

const WORKSPACE_ROOT = realpathSync(mkdtempSync(join(tmpdir(), "lax-ws-")));
const WORKSPACE = join(WORKSPACE_ROOT, "workspace");
mkdirSync(WORKSPACE, { recursive: true });
afterAll(() => rmSync(WORKSPACE_ROOT, { recursive: true, force: true }));
let savedLaxDir: string | undefined;
let suiteLaxDir: string;

beforeAll(() => {
  savedLaxDir = process.env.LAX_DATA_DIR;
  suiteLaxDir = mkdtempSync(join(tmpdir(), "layer-core-test-"));
  process.env.LAX_DATA_DIR = suiteLaxDir;
  writeFileSync(
    join(suiteLaxDir, "egress-allowlist.json"),
    JSON.stringify(["api.github.com", "example.com"]),
    "utf-8",
  );
});
afterAll(() => {
  if (savedLaxDir === undefined) delete process.env.LAX_DATA_DIR;
  else process.env.LAX_DATA_DIR = savedLaxDir;
  rmSync(suiteLaxDir, { recursive: true, force: true });
});

function makeLayer() {
  return new SecurityLayer(WORKSPACE, "common");
}

describe("SecurityLayer kernel-class dispatch", () => {
  describe("named cases unchanged", () => {
    it("read: same result as evaluateFileAccess", () => {
      const sec = makeLayer();
      const path = resolve(WORKSPACE, "foo.txt");
      const expected = evaluateFileAccess(
        resolve(WORKSPACE),
        "common",
        () => false,
        "read",
        path,
      );
      const d = sec.evaluate({ toolName: "read", args: { path }, sessionId: "t" });
      expect(d.allowed).toBe(expected.allowed);
      expect(d.reason).toBe(expected.reason);
    });

    it("write: same result as evaluateFileAccess", () => {
      const sec = makeLayer();
      const path = resolve(WORKSPACE, "foo.txt");
      const expected = evaluateFileAccess(
        resolve(WORKSPACE),
        "common",
        () => false,
        "write",
        path,
      );
      const d = sec.evaluate({ toolName: "write", args: { path }, sessionId: "t" });
      expect(d.allowed).toBe(expected.allowed);
      expect(d.reason).toBe(expected.reason);
    });

    it("edit: same result as evaluateFileAccess", () => {
      const sec = makeLayer();
      const path = resolve(WORKSPACE, "foo.txt");
      const expected = evaluateFileAccess(
        resolve(WORKSPACE),
        "common",
        () => false,
        "edit",
        path,
      );
      const d = sec.evaluate({ toolName: "edit", args: { path }, sessionId: "t" });
      expect(d.allowed).toBe(expected.allowed);
      expect(d.reason).toBe(expected.reason);
    });

    it("bash: routes through evaluateShellCommand (safe command allowed)", () => {
      const sec = makeLayer();
      // bash passes through two layers now — command-shape vetting
      // (evaluateShellCommand) then file-access confinement (the path guard).
      // A path-free safe command clears both.
      expect(evaluateShellCommand("ls").allowed).toBe(true);
      const d = sec.evaluate({ toolName: "bash", args: { command: "ls" }, sessionId: "t" });
      expect(d.allowed).toBe(true);
    });

    it("bash: blocks shell metacharacters", () => {
      const sec = makeLayer();
      const d = sec.evaluate({
        toolName: "bash",
        args: { command: "ls; rm -rf /" },
        sessionId: "t",
      });
      expect(d.allowed).toBe(false);
    });

    it("web_fetch: SSRF gate still fires on private IP", () => {
      const sec = makeLayer();
      const d = sec.evaluate({
        toolName: "web_fetch",
        args: { url: "http://127.0.0.1" },
        sessionId: "t",
      });
      expect(d.allowed).toBe(false);
    });

    it("web_fetch: public URL allowed (host on suite allowlist)", () => {
      const sec = makeLayer();
      // The suite fixture allowlists api.github.com — direct evaluateWebFetch
      // with the same inputs must agree.
      const expected = evaluateWebFetch(
        new Set(["api.github.com"]),
        true,
        "7007",
        "https://api.github.com",
      );
      const d = sec.evaluate({
        toolName: "web_fetch",
        args: { url: "https://api.github.com" },
        sessionId: "t",
      });
      expect(d.allowed).toBe(expected.allowed);
      expect(d.allowed).toBe(true);
    });

    it("http_request: SSRF gate still fires on cloud metadata", () => {
      const sec = makeLayer();
      const d = sec.evaluate({
        toolName: "http_request",
        args: { url: "http://169.254.169.254/metadata" },
        sessionId: "t",
      });
      expect(d.allowed).toBe(false);
    });

    // Which tools take that gate is read off the row (an http-class tool with
    // a site destination), not a list of two names.
    it("any http tool addressed by URL is SSRF-checked, and refused when it names no URL", () => {
      const sec = makeLayer();
      expect(sec.evaluate({ toolName: "youtube_analyze", args: { url: "http://169.254.169.254/x" }, sessionId: "t" }).allowed).toBe(false);
      expect(sec.evaluate({ toolName: "youtube_analyze", args: {}, sessionId: "t" }).allowed).toBe(false);
      expect(sec.evaluate({ toolName: "web_fetch", args: {}, sessionId: "t" }).allowed).toBe(false);
    });

    it("a card without a picture reaches no site and is shown; a picture is still SSRF-checked (2026-11-09)", () => {
      const sec = makeLayer();
      const links = [{ label: "View on Amazon", url: "https://www.amazon.com/clp/B0D5ZXVQYR" }];
      expect(sec.evaluate({ toolName: "show_card", args: { title: "LMNT Sparkling", links }, sessionId: "t" }).allowed).toBe(true);
      expect(sec.evaluate({ toolName: "show_card", args: { title: "LMNT Sparkling", image: "  ", links }, sessionId: "t" }).allowed).toBe(true);
      expect(sec.evaluate({ toolName: "show_card", args: { title: "x", image: "http://169.254.169.254/latest" }, sessionId: "t" }).allowed).toBe(false);
      expect(sec.evaluate({ toolName: "show_card", args: { title: "x", image: "not a url" }, sessionId: "t" }).allowed).toBe(false);
      // A picture the app already serves reaches no site: a voice call's own
      // stickers were refused as "invalid URL" (2026-12-16). Only that prefix.
      expect(sec.evaluate({ toolName: "show_card", args: { title: "x", image: "/images/edit_1.png" }, sessionId: "t" }).allowed).toBe(true);
      expect(sec.evaluate({ toolName: "show_card", args: { title: "x", image: "/etc/passwd" }, sessionId: "t" }).allowed).toBe(false);
    });

    it("an http tool whose row names no site still passes with no URL (its destination is fixed inside it)", () => {
      const sec = makeLayer();
      expect(sec.evaluate({ toolName: "email_folders", args: {}, sessionId: "t" }).allowed).toBe(true);
    });
  });

  // ── 4: Browser unchanged ──

  describe("browser unchanged", () => {
    it("localhost navigate allowed", () => {
      const sec = makeLayer();
      const d = sec.evaluate({
        toolName: "browser",
        args: { action: "navigate", url: "http://localhost:3000" },
        sessionId: "t",
      });
      expect(d.allowed).toBe(true);
    });

    it("127.0.0.1 navigate allowed", () => {
      const sec = makeLayer();
      const d = sec.evaluate({
        toolName: "browser",
        args: { action: "navigate", url: "http://127.0.0.1:8080" },
        sessionId: "t",
      });
      expect(d.allowed).toBe(true);
    });

    it("private network navigate blocked", () => {
      const sec = makeLayer();
      const d = sec.evaluate({
        toolName: "browser",
        args: { action: "navigate", url: "http://192.168.1.1" },
        sessionId: "t",
      });
      expect(d.allowed).toBe(false);
    });

    it("public URL navigate allowed", () => {
      const sec = makeLayer();
      const d = sec.evaluate({
        toolName: "browser",
        args: { action: "navigate", url: "https://example.com" },
        sessionId: "t",
      });
      expect(d.allowed).toBe(true);
    });

    it("invalid URL blocked", () => {
      const sec = makeLayer();
      const d = sec.evaluate({
        toolName: "browser",
        args: { action: "navigate", url: "not-a-url" },
        sessionId: "t",
      });
      expect(d.allowed).toBe(false);
    });

    it("non-navigate action allowed (no URL gate)", () => {
      const sec = makeLayer();
      const d = sec.evaluate({
        toolName: "browser",
        args: { action: "click", selector: "#btn" },
        sessionId: "t",
      });
      expect(d.allowed).toBe(true);
    });
  });

  // ── 4b: new_tab urls[] batch gets the same per-URL pre-check ──

  describe("browser new_tab urls[] batch", () => {
    it("denied entry in urls is denied, reason names the offending url", () => {
      const sec = makeLayer();
      const d = sec.evaluate({
        toolName: "browser",
        args: { action: "new_tab", urls: ["http://192.168.1.1"] },
        sessionId: "t",
      });
      expect(d.allowed).toBe(false);
      expect(d.reason).toContain("http://192.168.1.1");
    });

    it("mixed allowed + denied array is denied (deny wins), naming the denied url", () => {
      const sec = makeLayer();
      const d = sec.evaluate({
        toolName: "browser",
        args: { action: "new_tab", urls: ["https://example.com", "http://192.168.1.1"] },
        sessionId: "t",
      });
      expect(d.allowed).toBe(false);
      expect(d.reason).toContain("http://192.168.1.1");
      expect(d.reason).not.toContain("example.com");
    });

    it("all-allowed array is allowed (public + localhost carve-out per URL)", () => {
      const sec = makeLayer();
      const d = sec.evaluate({
        toolName: "browser",
        args: { action: "new_tab", urls: ["https://example.com", "http://localhost:3000"] },
        sessionId: "t",
      });
      expect(d.allowed).toBe(true);
    });

    it("invalid URL entry in urls is blocked", () => {
      const sec = makeLayer();
      const d = sec.evaluate({
        toolName: "browser",
        args: { action: "new_tab", urls: ["not-a-url"] },
        sessionId: "t",
      });
      expect(d.allowed).toBe(false);
      expect(d.reason).toContain("not-a-url");
    });

    it("urls takes precedence over url: denied urls entry blocks even with allowed url", () => {
      const sec = makeLayer();
      const d = sec.evaluate({
        toolName: "browser",
        args: { action: "new_tab", url: "https://example.com", urls: ["http://192.168.1.1"] },
        sessionId: "t",
      });
      expect(d.allowed).toBe(false);
    });

    it("empty urls array falls back to url path unchanged", () => {
      const sec = makeLayer();
      const d = sec.evaluate({
        toolName: "browser",
        args: { action: "new_tab", url: "http://192.168.1.1", urls: [] },
        sessionId: "t",
      });
      expect(d.allowed).toBe(false);
    });

    it("blank urls entries are normalized away before falling back to url", () => {
      const sec = makeLayer();
      const d = sec.evaluate({
        toolName: "browser",
        args: { action: "new_tab", url: "https://example.com", urls: ["", "  "] },
        sessionId: "t",
      });
      expect(d.allowed).toBe(true);
    });

    it("blank entries do not block otherwise valid batch urls", () => {
      const sec = makeLayer();
      const d = sec.evaluate({
        toolName: "browser",
        args: { action: "new_tab", urls: ["", "https://example.com", "  "] },
        sessionId: "t",
      });
      expect(d.allowed).toBe(true);
    });

    it("more than ten normalized urls is blocked before navigation", () => {
      const sec = makeLayer();
      const d = sec.evaluate({
        toolName: "browser",
        args: {
          action: "new_tab",
          urls: Array.from({ length: 11 }, (_, i) => `https://example.com/${i}`),
        },
        sessionId: "t",
      });
      expect(d.allowed).toBe(false);
      expect(d.reason).toContain("at most 10 URLs");
    });

    it("an overlong url is blocked before navigation", () => {
      const sec = makeLayer();
      const d = sec.evaluate({
        toolName: "browser",
        args: { action: "new_tab", urls: [`https://example.com/${"a".repeat(2048)}`] },
        sessionId: "t",
      });
      expect(d.allowed).toBe(false);
      expect(d.reason).toContain("2048-character limit");
    });
  });

  // ── 5: delete_file now goes through file-access (was default-allow) ──

  describe("delete_file (file-class, path-arg)", () => {
    it("allowed for workspace path", () => {
      const sec = makeLayer();
      const path = resolve(WORKSPACE, "tmp.txt");
      const d = sec.evaluate({
        toolName: "delete_file",
        args: { path },
        sessionId: "t",
      });
      expect(d.allowed).toBe(true);
    });

    it("blocked for system path outside user dirs (common mode)", () => {
      const sec = makeLayer();
      const d = sec.evaluate({
        toolName: "delete_file",
        args: { path: "/etc/shadow" },
        sessionId: "t",
      });
      expect(d.allowed).toBe(false);
    });
  });

  // ── 6-7: http-class dispatch ──

  describe("http-class tools (no explicit case)", () => {
    it("http-class tool with URL goes through SSRF / egress allowlist", () => {
      const sec = makeLayer();
      const d = sec.evaluate({
        toolName: "extract_site_assets",
        args: { url: "http://127.0.0.1" },
        sessionId: "t",
      });
      expect(d.allowed).toBe(false);
    });

    it("http-class tool with URL allowed for public URL", () => {
      const sec = makeLayer();
      const d = sec.evaluate({
        toolName: "extract_site_assets",
        args: { url: "https://example.com" },
        sessionId: "t",
      });
      expect(d.allowed).toBe(true);
    });

    it("http-class tool without URL allowed with internal-destination reason", () => {
      const sec = makeLayer();
      const d = sec.evaluate({
        toolName: "email_send",
        args: { to: "a@b.com", subject: "hi", body: "x" },
        sessionId: "t",
      });
      expect(d.allowed).toBe(true);
      expect(d.reason).toMatch(/destination is internal/);
    });
  });

  // ── 8: shell-class non-bash ──

  describe("shell-class non-bash tools", () => {
    // Shell-class non-bash tools (process_start) now route their command
    // through the SAME evaluateShellCommand scan bash gets, instead of an
    // unconditional allow — closing the background-shell bypass.
    it("process_start: a benign command is allowed", () => {
      const sec = makeLayer();
      const d = sec.evaluate({
        toolName: "process_start",
        args: { command: "node script.js" },
        sessionId: "t",
      });
      expect(d.allowed).toBe(true);
    });

    it("process_start: a denylisted command is blocked (no longer auto-allowed)", () => {
      const sec = makeLayer();
      const d = sec.evaluate({
        toolName: "process_start",
        args: { command: "rm -rf /tmp/x" },
        sessionId: "t",
      });
      expect(d.allowed).toBe(false);
    });

    it("shell-class tool with no command arg falls through to kernel/tool gate", () => {
      const sec = makeLayer();
      const d = sec.evaluate({
        toolName: "process_status",
        args: { session_id: "px-abc" },
        sessionId: "t",
      });
      expect(d.allowed).toBe(true);
      expect(d.reason).toMatch(/shell-class tool/);
    });

    // The spawn's cwd is a path the command opens, so it is confined to the
    // file-access mode like every path the command names.
    it("cwd outside the file-access boundary is blocked, for every shell-class spawner", () => {
      const sec = new SecurityLayer(WORKSPACE, "workspace");
      const outside = resolve(tmpdir(), "lax-elsewhere");
      for (const [toolName, args] of [
        ["process_start", { command: "node server.js" }],
        ["process_restart", { command: "node server.js" }],
        ["app_serve_backend", { app_id: "demo", command: "npm run dev", port: 3000 }],
        ["app_serve_frontend", { app_id: "demo", command: "npm run dev", port: 5173 }],
      ] as const) {
        const blocked = sec.evaluate({ toolName, args: { ...args, cwd: outside }, sessionId: "t" });
        expect(blocked.allowed, toolName).toBe(false);
        expect(blocked.reason, toolName).toMatch(/cwd .* outside the workspace file-access boundary/);
        expect(sec.evaluate({ toolName, args: { ...args, cwd: resolve(WORKSPACE, "app") }, sessionId: "t" }).allowed, toolName).toBe(true);
      }
    });

    it("a restart that names no command vets the tracked session's command and cwd", () => {
      const sec = new SecurityLayer(WORKSPACE, "workspace");
      SESSIONS.set("px-tracked", { command: "cat /etc/passwd", cwdHint: WORKSPACE } as ProcessSession);
      SESSIONS.set("px-benign", { command: "node server.js", cwdHint: resolve(tmpdir(), "lax-elsewhere") } as ProcessSession);
      SESSIONS.set("px-clean", { command: "node server.js", cwdHint: WORKSPACE } as ProcessSession);
      try {
        const inherited = sec.evaluate({ toolName: "process_restart", args: { session_id: "px-tracked" }, sessionId: "t" });
        expect(inherited.allowed).toBe(false);
        expect(inherited.reason).toMatch(/\/etc\/passwd/);
        const cwd = sec.evaluate({ toolName: "process_restart", args: { session_id: "px-benign" }, sessionId: "t" });
        expect(cwd.allowed).toBe(false);
        expect(cwd.reason).toMatch(/cwd/);
        expect(sec.evaluate({ toolName: "process_restart", args: { session_id: "px-clean", port: 3000 }, sessionId: "t" }).allowed).toBe(true);
        // An explicit command wins over the inherited one, and is what gets vetted.
        expect(sec.evaluate({ toolName: "process_restart", args: { session_id: "px-tracked", command: "node server.js" }, sessionId: "t" }).allowed).toBe(true);
      } finally {
        for (const id of ["px-tracked", "px-benign", "px-clean"]) SESSIONS.delete(id);
      }
    });

    it("a restart with nothing to vet is blocked, not passed through as command-less", () => {
      const sec = makeLayer();
      const none = sec.evaluate({ toolName: "process_restart", args: { port: 3000 }, sessionId: "t" });
      expect(none.allowed).toBe(false);
      expect(none.reason).toMatch(/no command to vet/);
      const unknown = sec.evaluate({ toolName: "process_restart", args: { session_id: "px-nope" }, sessionId: "t" });
      expect(unknown.allowed).toBe(false);
      expect(unknown.reason).toMatch(/not a tracked session/);
    });
  });

  // ── R4-15: /dev/tcp reverse-shell / exfil (spaced AND glued redirect) ──
});
