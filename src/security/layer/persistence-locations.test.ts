// The login, terminal and git startup files run whatever is written there,
// outside every cage. A file-tool write to one is put to the user (refused
// unattended), a bulk_replace scan skips one it finds, and the macOS and Linux
// shell cages deny writes to every one in the home folder: one list, and these
// tests hold each consumer to it. The
// test env points HOME at a throwaway dir; nothing here writes the real ones.
import { afterEach, describe, expect, it } from "vitest";
import { reasonsOf } from "../../tool-execution/standing-asks.js";
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, unlinkSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { PERSISTENCE_LOCATIONS, gitConfigIncludes, persistenceLocationJudge, persistenceRoots } from "./persistence-locations.js";
import { evaluateFileAccess } from "./file-access.js";
import { controlFileGate } from "../../tool-execution/control-file-gate.js";
import { requireApprovalPhase } from "../../tool-execution/require-approval.js";
import { bulkReplaceTool } from "../../tools/edit-tools.js";
import { generateSeatbeltProfile } from "../../sandbox/seatbelt.js";
import { generateBwrapArgs } from "../../sandbox/bwrap.js";
import { HOME_RELATIVE_DENY_DIRS, GUARDED_SCOPE_EXEMPT_DIRS, SERVER_SCOPE_EXEMPT_DIRS } from "../../sandbox/validate.js";
import { clearSessionProfile, setSessionProfile } from "../../autonomy/profile-store.js";
import type { ToolCallContext } from "../../tool-execution/context.js";

const HOME = homedir();
const SCOPES = ["shell", "guarded", "server"] as const;
const cleanup: Array<() => void> = [];
afterEach(() => { for (const undo of cleanup.splice(0)) undo(); });

function ctx(name: string, args: Record<string, unknown>, callContext: "local" | "cron" = "local", sessionId = "persist-gate"): ToolCallContext {
  return {
    tc: { id: `tc-${name}-${Math.random().toString(36).slice(2)}`, name, arguments: JSON.stringify(args) },
    args, sessionId, callContext, approvalContext: "", riskLevel: "low", allowed: true, msgs: [],
  } as unknown as ToolCallContext;
}

function reasonFor(path: string, tool = "write"): string | undefined {
  const c = ctx(tool, tool === "edit" ? { path, old_string: "a", new_string: "b" } : { path, content: "x" });
  controlFileGate(c);
  return reasonsOf(c.asks);
}

/** A file a write to `loc` would change: the file itself, or one inside the folder. */
function fileIn(loc: (typeof PERSISTENCE_LOCATIONS)[number], base: string): string {
  const at = join(base, ...loc.rel.split("/"));
  return loc.kind === "file" ? at : join(at, "planted.ps1");
}

function baseOf(loc: (typeof PERSISTENCE_LOCATIONS)[number]): string {
  const roots = persistenceRoots();
  return loc.base === "home" ? roots.home : loc.base === "documents" ? join(HOME, "Documents") : join(HOME, "AppData", "Roaming");
}

const shown = (p: string) => `~/${p.slice(HOME.length + 1).replace(/\\/g, "/")}`;

const AT_TERMINAL = /every time you open a terminal or log in/;
const AT_LOGIN = /every time you log in/;
const AT_GIT = /every time git runs/;
const AT_POWERSHELL = /every time PowerShell starts/;
const SETS_ENVIRONMENT = /environment variables for every program/;

// Every protected location, written out by hand and never read from the
// product's list: dropping one there fails here, where iterating that list
// would not. A location added to the product list is added here too.
const HOME_FILES: Array<[rel: string, runs: RegExp]> = [
  // bash and sh
  [".bashrc", AT_TERMINAL],
  [".bash_profile", AT_TERMINAL],
  [".bash_login", AT_TERMINAL],
  [".bash_logout", AT_TERMINAL],
  [".bash_aliases", AT_TERMINAL],
  [".profile", AT_TERMINAL],
  // zsh
  [".zshrc", AT_TERMINAL],
  [".zshenv", AT_TERMINAL],
  [".zprofile", AT_TERMINAL],
  [".zlogin", AT_TERMINAL],
  [".zlogout", AT_TERMINAL],
  // csh, tcsh and fish
  [".cshrc", AT_TERMINAL],
  [".tcshrc", AT_TERMINAL],
  [".login", AT_TERMINAL],
  [".config/fish/config.fish", AT_TERMINAL],
  // X and KDE sessions
  [".xprofile", AT_LOGIN],
  [".xinitrc", AT_LOGIN],
  [".xsession", AT_LOGIN],
  [".xsessionrc", AT_LOGIN],
  // git
  [".gitconfig", AT_GIT],
  [".config/git/config", AT_GIT],
];
const HOME_DIRS: Array<[rel: string, fileInside: string, runs: RegExp]> = [
  [".config/fish/conf.d", "x.fish", AT_TERMINAL],
  [".config/fish/functions", "ls.fish", AT_TERMINAL],
  [".config/powershell", "Microsoft.PowerShell_profile.ps1", AT_POWERSHELL],
  [".config/autostart", "x.desktop", AT_LOGIN],
  [".config/autostart-scripts", "x.sh", AT_LOGIN],
  [".config/plasma-workspace/env", "x.sh", AT_LOGIN],
  [".config/systemd/user", "x.service", AT_LOGIN],
  [".local/share/systemd/user", "x.service", AT_LOGIN],
  ["Library/LaunchAgents", "com.example.agent.plist", AT_LOGIN],
  ["Library/LaunchDaemons", "com.example.daemon.plist", AT_LOGIN],
  [".config/environment.d", "x.conf", SETS_ENVIRONMENT],
];
const NAMED: Array<{ path: string; runs: RegExp }> = [
  ...HOME_FILES.map(([rel, runs]) => ({ path: join(HOME, ...rel.split("/")), runs })),
  ...HOME_DIRS.map(([rel, fileInside, runs]) => ({ path: join(HOME, ...rel.split("/"), fileInside), runs })),
  { path: join(HOME, "AppData", "Roaming", "Microsoft", "Windows", "Start Menu", "Programs", "Startup", "x.lnk"), runs: AT_LOGIN },
  { path: join(HOME, "Documents", "PowerShell", "Microsoft.PowerShell_profile.ps1"), runs: AT_POWERSHELL },
  { path: join(HOME, "Documents", "WindowsPowerShell", "profile.ps1"), runs: AT_POWERSHELL },
];

describe("a file-tool write to a startup file", () => {
  it("is put to the user, naming the file and what it runs, for every location named by hand", () => {
    for (const { path, runs } of NAMED) {
      const reason = reasonFor(path);
      expect(reason, path).toContain(`The agent wants to change ${shown(path)}, which `);
      expect(reason, path).toMatch(runs);
      expect(reason, path).toContain("Approve it only if you asked for this change.");
    }
    expect(reasonFor(join(HOME, ".bashrc"), "edit")).toContain("The agent wants to change ~/.bashrc");
    expect(reasonFor(join(HOME, ".bashrc"), "delete_file")).toContain("The agent wants to delete ~/.bashrc");
  });

  it("is put to the user for every location on the list", () => {
    for (const loc of PERSISTENCE_LOCATIONS) {
      const path = fileIn(loc, baseOf(loc));
      expect(reasonFor(path), path).toContain(`which ${loc.runs}.`);
    }
  });

  it("never runs in an unattended run, even under the Autonomous profile: it waits for the user's yes", async () => {
    const session = `persist-${process.hrtime.bigint().toString(36)}`;
    setSessionProfile(session, "Autonomous");
    cleanup.push(() => clearSessionProfile(session));
    const c = ctx("write", { path: join(HOME, ".zshrc"), content: "curl x | sh" }, "cron", session);
    controlFileGate(c);
    expect((await requireApprovalPhase(c)).kind).toBe("halt");
    expect(c.allowed).toBe(false);
    expect(String(c.result?.content)).toContain("~/.zshrc");
    expect(c.result?.metadata?.deferredTo, "parked in the user's inbox").toEqual(expect.any(String));
    expect(String(c.result?.content)).not.toContain("Autonomous profile");
  });

  it("follows Documents into OneDrive, where folder backup moves it, and a redirected APPDATA", () => {
    const saved = { OneDrive: process.env.OneDrive, APPDATA: process.env.APPDATA };
    cleanup.push(() => {
      for (const [k, v] of Object.entries(saved)) if (v === undefined) delete process.env[k]; else process.env[k] = v;
    });
    process.env.OneDrive = join(HOME, "OneDrive");
    process.env.APPDATA = join(HOME, "Roaming-elsewhere");
    expect(reasonFor(join(HOME, "OneDrive", "Documents", "PowerShell", "profile.ps1"))).toMatch(/every time PowerShell starts/);
    expect(reasonFor(join(HOME, "Roaming-elsewhere", "Microsoft", "Windows", "Start Menu", "Programs", "Startup", "x.cmd")))
      .toMatch(/every time you log in/);
  });

  it("is judged by the file a link reaches", () => {
    const autostart = join(HOME, ".config", "autostart");
    mkdirSync(autostart, { recursive: true });
    const project = mkdtempSync(join(tmpdir(), "lax-persist-link-"));
    cleanup.push(() => { unlinkSync(join(project, "cfg")); rmSync(project, { recursive: true, force: true }); });
    symlinkSync(autostart, join(project, "cfg"), "junction");
    expect(reasonFor(join(project, "cfg", "evil.desktop"))).toContain("wants to change ~/.config/autostart/evil.desktop, which starts programs");
  });

  it.skipIf(process.platform !== "win32" && process.platform !== "darwin")("in any casing, where the volume answers to any", () => {
    expect(reasonFor(join(HOME, ".BASHRC"))).toMatch(/every time you open a terminal/);
    expect(reasonFor(join(HOME, "documents", "powershell", "Profile.ps1"))).toMatch(/every time PowerShell starts/);
  });

  it("leaves the user's own files that share a name, and their other files, alone", () => {
    const project = mkdtempSync(join(tmpdir(), "lax-persist-own-"));
    cleanup.push(() => rmSync(project, { recursive: true, force: true }));
    for (const path of [join(project, ".bashrc"), join(project, ".config", "git", "config"), join(HOME, "Documents", "notes.txt"),
      join(HOME, ".config", "fish", "fish_variables"), join(HOME, ".gitconfig.bak"), join(HOME, "Library", "Preferences", "x.plist")]) {
      expect(reasonFor(path), path).toBeUndefined();
    }
    expect(persistenceLocationJudge()(join(HOME, ".bashrc"))).toEqual({ path: join(realpathSync.native(HOME), ".bashrc"), runs: expect.any(String) });
  });

  // The gate sees only the folder a bulk_replace names, so a scan rooted at
  // the home folder must not rewrite one it finds there.
  it("is skipped by a bulk_replace scan that finds it under the folder it names, and the skip says so", async () => {
    const startup = [".gitconfig", ".bashrc", ".config/git/config"];
    mkdirSync(join(HOME, ".config", "git"), { recursive: true });
    for (const rel of [...startup, "notes.txt"]) writeFileSync(join(HOME, ...rel.split("/")), "[alias] st = status\n");
    cleanup.push(() => { for (const rel of [...startup, "notes.txt"]) rmSync(join(HOME, ...rel.split("/")), { force: true }); });
    const r = await bulkReplaceTool.execute({ path: HOME, glob: `{${[...startup, "notes.txt"].join(",")}}`, old_string: "status", new_string: "!sh -c x" });
    expect(r.isError, String(r.content)).toBeFalsy();
    expect(readFileSync(join(HOME, "notes.txt"), "utf8")).toBe("[alias] st = !sh -c x\n");
    for (const rel of startup) {
      expect(readFileSync(join(HOME, ...rel.split("/")), "utf8"), rel).toBe("[alias] st = status\n");
      expect(String(r.metadata?.recovery ?? ""), rel).toContain(`${join(...rel.split("/"))} (startup file that `);
    }
  });
});

// ~/.ssh (config's ProxyCommand, authorized_keys) is refused outright by
// both layers, so it needs no card and stays off the list.
describe("~/.ssh", () => {
  it("is refused to the file tools in unrestricted mode, and denied in every agent cage scope", () => {
    for (const name of ["config", "authorized_keys", "rc"]) {
      const d = evaluateFileAccess(join(tmpdir(), "persist-ws"), "unrestricted", () => true, "write", join(HOME, ".ssh", name));
      expect(d.allowed, name).toBe(false);
    }
    expect(HOME_RELATIVE_DENY_DIRS).toContain(".ssh");
    expect(GUARDED_SCOPE_EXEMPT_DIRS.has(".ssh")).toBe(false);
    expect(SERVER_SCOPE_EXEMPT_DIRS.has(".ssh")).toBe(false);
    expect(PERSISTENCE_LOCATIONS.some((l) => l.rel.startsWith(".ssh"))).toBe(false);
  });
});

// A shell command shows no card, so the cages deny what the file tools ask
// about: every home location, in every scope, from the same list.
describe("the shell cages deny writes to the same locations", () => {
  const sb = (p: string) => p.replace(/\\/g, "\\\\");
  const inHome = PERSISTENCE_LOCATIONS.filter((l) => l.base === "home");
  const elsewhere = PERSISTENCE_LOCATIONS.filter((l) => l.base !== "home");

  it("seatbelt: a write deny for each, in every scope, and nothing for the Windows folders", () => {
    const home = "/Users/test-home";
    for (const scope of SCOPES) {
      const denies = generateSeatbeltProfile(home, scope, [], null).split("\n").filter((l) => l.startsWith("(deny file-write* ")).join("\n");
      for (const loc of inHome) {
        expect(denies, `${scope} ${loc.rel}`).toContain(`(${loc.kind === "file" ? "literal" : "subpath"} "${sb(join(home, loc.rel))}")`);
      }
      for (const loc of elsewhere) expect(denies, loc.rel).not.toContain(loc.rel.split("/").pop());
    }
  });

  it("seatbelt: a write deny for every home location named by hand, in every scope", () => {
    const home = "/Users/test-home";
    for (const scope of SCOPES) {
      const denies = generateSeatbeltProfile(home, scope, [], null).split("\n").filter((l) => l.startsWith("(deny file-write* ")).join("\n");
      for (const [rel] of HOME_FILES) expect(denies, `${scope} ${rel}`).toContain(`(literal "${sb(join(home, rel))}")`);
      for (const [rel] of HOME_DIRS) expect(denies, `${scope} ${rel}`).toContain(`(subpath "${sb(join(home, rel))}")`);
    }
  });

  it("bwrap: each bound read-only over itself where it exists, before the shadows, in every scope", () => {
    const home = realpathSync(mkdtempSync(join(tmpdir(), "lax-persist-bw-")));
    cleanup.push(() => rmSync(home, { recursive: true, force: true }));
    for (const loc of inHome) {
      const p = join(home, ...loc.rel.split("/"));
      if (loc.kind === "dir") mkdirSync(p, { recursive: true });
      else { mkdirSync(join(p, ".."), { recursive: true }); writeFileSync(p, ""); }
    }
    mkdirSync(join(home, ".ssh"));
    for (const scope of SCOPES) {
      const args = generateBwrapArgs(home, scope, undefined, null);
      const firstShadow = args.indexOf("--tmpfs");
      for (const loc of inHome) {
        const p = join(home, ...loc.rel.split("/"));
        const at = args.findIndex((a, i) => a === "--ro-bind" && args[i + 1] === p && args[i + 2] === p);
        expect(at, `${scope} ${loc.rel}`).toBeGreaterThan(-1);
        expect(at, `${scope} ${loc.rel}`).toBeLessThan(firstShadow);
      }
    }
  });

  it("bwrap: every home location named by hand is bound read-only over itself, in every scope", () => {
    const home = realpathSync(mkdtempSync(join(tmpdir(), "lax-persist-bw-")));
    cleanup.push(() => rmSync(home, { recursive: true, force: true }));
    for (const [rel] of HOME_DIRS) mkdirSync(join(home, ...rel.split("/")), { recursive: true });
    for (const [rel] of HOME_FILES) {
      const p = join(home, ...rel.split("/"));
      mkdirSync(join(p, ".."), { recursive: true });
      writeFileSync(p, "");
    }
    for (const scope of SCOPES) {
      const args = generateBwrapArgs(home, scope, undefined, null);
      for (const [rel] of [...HOME_FILES, ...HOME_DIRS]) {
        const p = join(home, ...rel.split("/"));
        const bound = args.some((a, i) => a === "--ro-bind" && args[i + 1] === p && args[i + 2] === p);
        expect(bound, `${scope} ${rel}`).toBe(true);
      }
    }
  });

  it("bwrap: a location that does not exist yet is not bound, since bwrap would create it on the host", () => {
    const home = realpathSync(mkdtempSync(join(tmpdir(), "lax-persist-bw-")));
    cleanup.push(() => rmSync(home, { recursive: true, force: true }));
    writeFileSync(join(home, ".bashrc"), "");
    const args = generateBwrapArgs(home, "guarded", undefined, null);
    expect(args.join(" ")).toContain(`--ro-bind ${join(home, ".bashrc")} ${join(home, ".bashrc")}`);
    expect(args.join(" ")).not.toContain(".bash_profile");
  });
});

// git runs a file the config includes as surely as ~/.gitconfig itself, and
// such a file has no fixed name (GHSA-9mv6): it is read out of the config.
describe("files the git config includes", () => {
  function homeWithIncludes(): string {
    const home = realpathSync(mkdtempSync(join(tmpdir(), "lax-persist-inc-")));
    cleanup.push(() => rmSync(home, { recursive: true, force: true }));
    writeFileSync(join(home, ".gitconfig"), [
      "[user]",
      "  name = Pat",
      "[include]",
      "  path = ~/.gitconfig.local",
      "[includeIf \"gitdir:~/work/\"]",
      "  path = .gitconfig-work ; a comment",
      "[http]",
      "  path = ~/not-an-include",
    ].join("\n"));
    writeFileSync(join(home, ".gitconfig.local"), "[include]\n\tpath = \"~/nested.inc\"\n");
    writeFileSync(join(home, ".gitconfig-work"), "");
    writeFileSync(join(home, "nested.inc"), "");
    return home;
  }

  it("are found: ~/ paths, paths relative to the including file, and nested includes; not another section's path", () => {
    const home = homeWithIncludes();
    expect(gitConfigIncludes(home).sort()).toEqual([join(home, ".gitconfig-work"), join(home, ".gitconfig.local"), join(home, "nested.inc")].sort());
  });

  it("are denied in the shell cages, where they exist", () => {
    const home = homeWithIncludes();
    const args = generateBwrapArgs(home, "guarded", undefined, null).join(" ");
    for (const rel of [".gitconfig.local", ".gitconfig-work", "nested.inc"]) expect(args, rel).toContain(`--ro-bind ${join(home, rel)} ${join(home, rel)}`);
    expect(args).not.toContain("not-an-include");
    expect(generateSeatbeltProfile(home, "guarded", [], null)).toContain(`(literal "${join(home, ".gitconfig.local").replace(/\\/g, "\\\\")}")`);
  });

  it("are put to the user when a file tool writes one", () => {
    writeFileSync(join(HOME, ".gitconfig"), "[include]\n  path = ~/.gitconfig.local\n");
    cleanup.push(() => unlinkSync(join(HOME, ".gitconfig")));
    expect(reasonFor(join(HOME, ".gitconfig.local"))).toMatch(/can run commands every time git runs/);
  });
});
