// A file the model writes: a secret the vault or the app holds, byte for byte,
// is refused whichever tool writes it. Anything that merely looks like a key is
// saved without a question: saving sends nothing off the machine, and the
// question is asked where the content would leave (the egress guard, the
// publish gate).
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
import type { ToolDefinition } from "../types.js";
import { appSecretSource, envSecretSource, redact, registerRedactedSecretValue, unregisterRedactedSecretValue, vaultSecretSource } from "../security/secrets/index.js";
import { TOOL_POLICIES } from "../tool-policy/tool-policies.data.js";
import { hasCapability, TOOL_PATH_ARGS } from "../tool-registry.js";
import { collectRuntimeTools } from "../tools/runtime-tool-names.js";
import { editTool } from "../tools/edit-tools.js";
import { writeTool } from "../tools/read-write-tools.js";
import { setAriRequired } from "../ari-kernel/state.js";
import { SecurityLayer } from "../security/index.js";
import { dispatchOne } from "./dispatch-one.test-helper.js";
import { heldSecretsWritten, heldSecretWriteGate, writesText } from "./held-secret-write-gate.js";
import { makeCtx } from "./capability-class-gates.test-helper.js";

const STORED = "vT9qL2xW7mK4pR8nZ3cY6bH1";
const VAULT = vaultSecretSource("TV_TEST_KEY");
const HELD_BY_APP = appSecretSource("operator-token");
const refused = (tool: string, args: Record<string, unknown>) => heldSecretsWritten(tool, args).length > 0;

afterEach(() => { for (const s of [undefined, VAULT, HELD_BY_APP]) unregisterRedactedSecretValue(STORED, s); });

describe("what is refused in a file", () => {
  it.each([
    `OPENAI_API_KEY = "sk-proj-${"A1b2C3d4E5f6G7h8I9j0K1l2M3n4O5p6Q7r8S9t0"}"`,
    `password = "hunter2hunter2hunter2hunter2"`,
    `token = ghp_${"abcdefghijklmnopqrstuvwxyz1234567890"}`,
    `aws_access_key_id = AKIAIOSFODNN7EXAMPLE`,
    `-----BEGIN RSA PRIVATE KEY-----\nMIIE\n-----END RSA PRIVATE KEY-----`,
    `{"url": "https://ods.od.nih.gov/factsheets/Calcium-HealthProfessional/"}`,
  ])("saves a key shape without refusing it or asking: %s", (content) => {
    expect(refused("write", { path: "/app/config.py", content })).toBe(false);
    expect(writeTool.confirmWithUser).toBeUndefined();
  });

  it("a value the vault or the app holds, plain or JSON-escaped", () => {
    for (const source of [VAULT, HELD_BY_APP]) {
      registerRedactedSecretValue(STORED, source);
      expect(refused("write", { path: "/app/a.js", content: `const key = "${STORED}";` }), source).toBe(true);
      unregisterRedactedSecretValue(STORED, source);
    }
    const quoted = `pa"ss\\w0rd-Zq8mK2pL`;
    registerRedactedSecretValue(quoted, VAULT);
    try {
      expect(refused("spreadsheet", { action: "write", file_path: "/a.xlsx", data: JSON.stringify([[quoted]]) })).toBe(true);
    } finally { unregisterRedactedSecretValue(quoted, VAULT); }
  });

  it("not a value the output masker only saw: it was registered for its shape", () => {
    registerRedactedSecretValue(STORED);
    expect(refused("write", { path: "/app/a.js", content: STORED })).toBe(false);
  });

  it("not in a stylesheet or an SVG, even for a stored secret", () => {
    registerRedactedSecretValue(STORED, VAULT);
    expect(refused("write", { path: "/app/a.svg", content: `<svg data-k="${STORED}"/>` })).toBe(false);
  });

  it("taking one out of a file is allowed; putting one in beside it is not", () => {
    registerRedactedSecretValue(STORED, VAULT);
    for (const [tool, out, back] of [
      ["edit", { old_string: STORED, new_string: "process.env.KEY" }, { old_string: "x", new_string: STORED }],
      ["bulk_replace", { old_string: STORED, new_string: "" }, { old_string: "x", new_string: STORED }],
      ["multi_edit", { edits: [{ old_string: STORED, new_string: "" }] }, { edits: [{ old_string: "x", new_string: STORED }] }],
      ["document", { action: "edit", find: STORED, replace: "" }, { action: "edit", find: "x", replace: STORED }],
    ] as const) {
      const path = { path: "/app/a.js", file_path: "/app/a.docx" };
      expect(refused(tool, { ...path, ...out }), tool).toBe(false);
      expect(refused(tool, { ...path, ...back }), tool).toBe(true);
    }
  });

  it("reads arguments nested as deep as a model can send them", () => {
    registerRedactedSecretValue(STORED, VAULT);
    let deep: unknown = STORED;
    for (let i = 0; i < 20_000; i++) deep = i % 2 ? [deep] : { a: deep };
    expect(refused("write", { path: "/app/a.js", content: deep })).toBe(true);
  });

  it("a call of the same tool that writes nothing is not judged", () => {
    registerRedactedSecretValue(STORED, VAULT);
    expect(refused("spreadsheet", { action: "read", file_path: "/a.xlsx", range: STORED })).toBe(false);
    expect(refused("delete_file", { path: `/app/${STORED}` })).toBe(false);
  });
});

describe("every tool that writes a file is judged", () => {
  // Every tool that is not read-only and that no fact below accounts for says
  // here why its text needs no look, whatever its risk tier: file writers rated
  // `safe` and `destructive` were never asked while only `workspace-write` was.
  const NOT_JUDGED: Record<string, string> = Object.fromEntries(Object.entries({
    "its text goes to the owner, an app or a service, never to a file: the outbound guard judges what leaves": [
      "show_card", "email_mark", "email_draft", "email_setup", "calendar_create_event", "clipboard_write", "generate_image", "edit_image", "generate_video",
    ],
    "it writes one fixed tag into a page the write tool made, never text from its arguments": ["open_mockup_editor"],
    "memory redacts every registered value on its one write path (memory/write-safely.ts)": [
      "memory_save", "memory_undo", "memory_consolidate", "memory_dream", "memory_ingest", "memory_reflect", "memory_reindex", "memory_set_user_field",
      "memory_update_profile", "remember", "update_fact", "migrate_agent",
    ],
    "the vault is where it puts the value": ["browser_capture_to_secret"],
    "it writes a picture it takes, or a page, of a file it reads; no argument is content": [
      "camera_capture", "screen_capture", "preview_document", "figures_check", "app_check", "holdout_seal", "holdout_judge", "build_next", "build_plan_resume",
      "run_build_plan", "project_kit",
    ],
    "a record in the app's own store, words between agents or a switch, not a file of the user's": [
      "project_create", "project_add_agent", "agent_spawn", "agent_redirect", "agent_pause", "agent_resume", "agent_message", "agent_escalate", "agent_wakeup",
      "work_assign", "mission_schedule_create", "mission_schedule_update", "mission_schedule_toggle", "app_action", "app_permissions", "issue_create", "issue_update",
      "issue_checkout", "issue_release", "update_plan", "wrap_up", "op_submit", "op_submit_async", "op_submit_batch", "op_redirect", "autopilot_start", "sidebar_pin",
      "sidebar_unpin", "sidebar_clear", "sidebar_restore_chat", "setting", "restart", "session_start",
    ],
    "a row in a database": ["sql_query", "ari_database", "ari_sqlite"],
    "it asks, lists, reads or searches; it changes no file": [
      "tool_search", "clipboard_read", "build_plan_status", "list_monitors", "ocr", "transcribe_media", "read_video_frames", "process_status", "process_list", "calendar_list_events",
      "calendar_check_availability", "sql_schema", "sql_explain", "task_list", "task_get", "autopilot_status", "op_wait", "op_status", "doctor", "usage_report",
      "memory_search", "search_past_sessions", "memory_get", "memory_recall", "memory_stats", "memory_discover", "memory_changes", "list_secrets",
      "get_secret_meta", "mission_schedule_list", "mission_schedule_reports", "agent_list", "project_list", "project_brief_read", "agent_status", "agent_output",
      "app_read", "app_query", "app_list", "app_design_brief", "issue_list", "issue_search", "agent_team_list", "agent_whoami", "ari_retrieval", "camera_watch",
      "voice_visual",
    ],
    "it hands over a file that exists, or stops, removes or installs something named": [
      "send_video", "send_image", "send_file", "code_handoff", "process_kill", "autopilot_stop", "op_kill", "apply_update", "email_delete", "email_move", "forget",
      "memory_forget", "memory_forget_imports", "marketplace_install", "mission_schedule_delete", "agent_cancel", "app_delete", "delete_file", "scratch_checkout",
    ],
    "words to the owner, an agent or the run that asked, kept in the app's own record": [
      "enter_plan_mode", "exit_plan_mode", "chunk_report", "skeptic_verdict", "breaker_findings", "build_decide", "notify_user", "agent_note", "ask_agent", "room_ask",
      "leave_note", "work_note",
    ],
    "it calls the owner's own helper program": ["helper_run"],
  }).flatMap(([why, names]) => names.map((name) => [name, why])));

  let tools: Map<string, ToolDefinition>;
  beforeAll(async () => { tools = await collectRuntimeTools(); }, 60_000);
  beforeEach(() => registerRedactedSecretValue(STORED, VAULT));

  const writing = () => [...tools.keys()].filter((name) => (TOOL_PATH_ARGS[name] ?? []).some((s) => s.action === "write" || s.action === "edit"));

  it("each tool with a path it writes refuses the secret in every argument that is not text it takes out", () => {
    expect(writing()).toEqual(expect.arrayContaining(["write", "edit", "edit_lines", "multi_edit", "bulk_replace", "ari_file", "spreadsheet", "document", "presentation", "pdf"]));
    for (const name of writing()) {
      const spec = TOOL_PATH_ARGS[name].find((s) => s.action === "write" || s.action === "edit")!;
      const base = { ...(spec.forActions ? { action: spec.forActions[0] } : {}), [spec.arg]: "/app/file.txt" };
      expect(writesText(name, base), name).toBe(true);
      const params = Object.keys((tools.get(name)!.parameters as { properties?: Record<string, unknown> }).properties ?? {});
      for (const arg of params) {
        if (arg in base || TOOL_POLICIES[name].replacesText?.includes(arg)) continue;
        expect(refused(name, { ...base, [arg]: [{ any: STORED }] }), `${name}.${arg}`).toBe(true);
      }
    }
  });

  it("every tool that can change something is judged, or says why not", () => {
    // What leaves is the outbound guard's, a command line the shell gate's.
    const judgedElsewhere = (name: string) => hasCapability(name, "egress") || hasCapability(name, "shell") || ["network-read", "external-comms", "secrets"].includes(TOOL_POLICIES[name].risk!);
    const unaccounted = [...tools].filter(([name, tool]) => {
      const row = TOOL_POLICIES[name];
      return row && !tool.readOnly && !row.writesFiles && !writing().includes(name) && !judgedElsewhere(name) && !NOT_JUDGED[name];
    }).map(([name]) => name);
    expect(unaccounted, "give the row `writesFiles`, or say in NOT_JUDGED why its text needs no look").toEqual([]);
    expect(Object.keys(NOT_JUDGED).filter((name) => !tools.has(name) || TOOL_POLICIES[name]?.writesFiles), "stale").toEqual([]);
    for (const name of ["agent_new", "agent_change", "self_edit", "room_add_helper"]) expect(TOOL_POLICIES[name].writesFiles, name).toBe(true);
  });

  it("a family is judged on the actions that write, each of which it has, and on no other", () => {
    for (const [name, row] of Object.entries(TOOL_POLICIES)) {
      if (!row.writesFiles) continue;
      const actions = row.writesFiles === true ? [undefined] : row.writesFiles.forActions;
      const has = ((tools.get(name)?.parameters as { properties?: { action?: { enum?: string[] } } })?.properties?.action?.enum) ?? [];
      for (const action of actions) {
        if (action) expect(has, name).toContain(action);
        expect(refused(name, { action, any: [STORED] }), `${name} ${action}`).toBe(true);
      }
    }
    for (const [name, action] of [["protocol", "search"], ["protocol", "get"], ["brand", "list"], ["skin", "apply"]]) {
      expect(refused(name, { action, query: STORED }), `${name} ${action}`).toBe(false);
    }
  });

  it("each argument a row says takes text out is one the tool has", () => {
    for (const [name, row] of Object.entries(TOOL_POLICIES)) {
      for (const arg of row.replacesText ?? []) expect(JSON.stringify(tools.get(name)?.parameters), `${name}.${arg}`).toContain(`"${arg.split(".").pop()}"`);
    }
  });
});

describe("the gate in the pipeline", () => {
  it("answers as a refusal of the security layer that names no value", () => {
    registerRedactedSecretValue(STORED, VAULT);
    const ctx = makeCtx("create_page", { name: "p", title: "t", content: `<b>${STORED}</b>` }, "held-gate");
    expect(heldSecretWriteGate(ctx).kind).not.toBe("continue");
    expect(ctx.result).toMatchObject({ status: "blocked", metadata: { layer: "security" } });
    expect(JSON.stringify(ctx.result)).not.toContain(STORED);
  });

  it("an edit that would put the secret in a file never runs", async () => {
    const dir = mkdtempSync(join(tmpdir(), "held-gate-"));
    const file = join(dir, "a.txt");
    writeFileSync(file, "key = TODO\n");
    registerRedactedSecretValue(STORED, VAULT);
    setAriRequired(false);
    try {
      const result = await dispatchOne(
        { id: "1", name: "edit", args: { path: file, old_string: "TODO", new_string: STORED } },
        { toolMap: new Map([["edit", editTool]]), security: new SecurityLayer(dir, "unrestricted"), sessionId: "held-gate-edit" },
      );
      expect(result.status).toBe("blocked");
      expect(result.content).toMatch(/stored secrets/);
      expect(readFileSync(file, "utf-8")).toBe("key = TODO\n");
    } finally {
      setAriRequired(true);
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

// `read` shows a key as a mask; writing back what was read put the mask on disk
// and the user's key was gone. Everything else that looks like it is somebody
// redacting on purpose, and was refused with the wrong reason (both 2026-12-25).
describe("a mask over the value it hides", () => {
  const RUN = "aB3dE5fG7hJ9kL2mN4pQ6rS8tU1vW3xY5zA7bC9dE2fG4hJ6kL8mN1pQ3rS5tU7v";
  const KEY = `gsk_${RUN.slice(0, 52)}`;
  let dir: string;
  beforeEach(() => { dir = mkdtempSync(join(tmpdir(), "mask-over-")); });
  afterEach(() => rmSync(dir, { recursive: true, force: true }));
  const file = (name: string, text: string) => { const path = join(dir, name); writeFileSync(path, text); return path; };
  const gate = (name: string, args: Record<string, unknown>) => { const ctx = makeCtx(name, args, "mask-over"); return { stopped: heldSecretWriteGate(ctx).kind !== "continue", text: ctx.result?.content ?? "", recovery: String(ctx.result?.metadata?.recovery ?? "") }; };
  const ENV = "DB_PASS=abc12345\nPORT=3000\n";

  it.each<[string, string, string, string, Record<string, unknown>]>([
    ["a file saved back as it was read", "a.js", `export const groq = "${KEY}";\n`, "write", { content: `export const groq = "gsk_****";\nexport const port = 4000;\n` }],
    ["other quotes and indentation", "b.yml", `groq: "${KEY}"\n`, "write", { content: "keys:\n    groq: 'gsk_****'\n" }],
    ["its line replaced by number", "c.js", `a\nconst k = "${KEY}";\nb\n`, "edit_lines", { start_line: 2, end_line: 2, new_string: `const k = "gsk_****";` }],
    ["a dotenv file as read showed it", ".env", ENV, "write", { content: "DB_PASS=<set>\nPORT=4000\n" }],
    ["the same, reordered, quoted and exported", ".env", ENV, "write", { content: `PORT=4000\nexport DB_PASS="<set>"\n` }],
  ])("is refused: %s", (_name, name, had, tool, args) => {
    const { stopped, text, recovery } = gate(tool, { path: file(name, had), ...args });
    expect(stopped).toBe(true);
    expect(text).toContain("read hid from you");
    expect(recovery).toContain("on purpose");
    expect(text + recovery).not.toContain(KEY);
  });

  it("an edit that quotes the mask is told why it matches nothing", () => {
    for (const [name, args] of [
      ["edit", { old_string: `const k = "gsk_****";`, new_string: "x" }], ["multi_edit", { edits: [{ old_string: `const k = "gsk_****";`, new_string: "x" }] }],
    ] as const) expect(gate(name, { path: file("d.js", `const k = "${KEY}";\n`), ...args }).text, name).toContain("matches nothing");
    expect(gate("edit", { path: file(".env", ENV), old_string: "PORT=<set>", new_string: "PORT=4000" }).text).toContain("matches nothing");
  });

  it.each<[string, string, string, string, Record<string, unknown>]>([
    ["a password in a log", "a.log", "login password=hunter2hunter2x ok\n", "write", { content: "login password=**** ok\n" }],
    ["the same as [REDACTED]", "a.log", "login password=hunter2hunter2x ok\n", "write", { content: "login password=[REDACTED] ok\n" }],
    ["a line of a doc", "b.md", "db password: hunter2hunter2x\n", "edit", { old_string: "db password: hunter2hunter2x", new_string: "db password: ****" }],
    ["by line number", "b.md", "db password: hunter2hunter2x\n", "edit_lines", { start_line: 1, end_line: 1, new_string: "db password: ****" }],
    ["a key the edit quotes", "c.md", `leaked ${KEY}\n`, "edit", { old_string: KEY, new_string: "gsk_****" }],
    ["a connection string", "d.ts", `const u = "postgres://a:hunter2x@h/db";\n`, "write", { content: `const u = "[redacted-secret:Database Connection String]";\n` }],
    ["a test that expects the mask, in the file that holds the key", "e.test.ts", `const k = "${KEY}";\n`, "write", { content: `const k = "${KEY}";\nexpect(mask(k)).toBe("gsk_****");\n` }],
    ["a stand-in in a template", ".env.example", "API_KEY=abcdef0123456789\n", "write", { content: "API_KEY=<set>\n" }],
    ["the rest of a file that hides one", "f.js", `const k = "${KEY}";\nport = 3000\n`, "edit", { old_string: "port = 3000", new_string: "port = 4000" }],
    ["a line inserted beside one", "g.js", `const k = "${KEY}";\n`, "edit_lines", { start_line: 1, insert: "after", new_string: "// shown as gsk_****" }],
    ["the value taken out for a reference", "h.js", `const k = "${KEY}";\n`, "write", { content: "const k = process.env.GROQ;\n" }],
  ])("is allowed: %s", (_name, name, had, tool, args) => {
    expect(gate(tool, { path: file(name, had), ...args }).stopped).toBe(false);
  });

  it("a replacement over a folder has seen what it replaces", () => {
    file("a.md", `leaked ${KEY}\n`);
    expect(gate("bulk_replace", { path: dir, old_string: KEY, new_string: "gsk_****" }).stopped).toBe(false);
  });

  it("no file of this repository is refused when its secrets are redacted on purpose, or when it is saved as it is", () => {
    for (const name of ["credential-patterns.ts", "known-key-formats.test.ts", "secret-scanner.test.ts", "error-text-mask.test.ts"]) {
      const path = fileURLToPath(new URL(`../security/secrets/${name}`, import.meta.url));
      const text = readFileSync(path, "utf-8");
      expect(gate("write", { path, content: text }).stopped, name).toBe(false);
      expect(gate("write", { path, content: redact(text) }).stopped, name).toBe(false);
    }
  });
});

// A vault also keeps what is no secret to a file: a region, a project's name.
it("the refusal names the vault's entry, so the owner can see why", () => {
  registerRedactedSecretValue(STORED, VAULT);
  const ctx = makeCtx("write", { path: "/app/a.ts", content: STORED }, "s");
  expect(heldSecretWriteGate(ctx).kind).not.toBe("continue");
  expect(String(ctx.result?.content)).toContain('the vault\'s "TV_TEST_KEY"');
});

describe("a stored value that is not a secret", () => {
  it.each([["SUPABASE_URL", "https://abcdefgh.supabase.co"], ["AWS_REGION", "us-east-1"], ["GITHUB_USER", "octocat"], ["GCP_PROJECT", "my-gcp-project-prod"], ["API_HOST", "api.example.com"]])("%s=%s goes in files", (name, value) => {
    const source = vaultSecretSource(name);
    registerRedactedSecretValue(value, source);
    try {
      for (const [tool, args] of [["write", { path: "/a.ts", content: value }], ["edit", { path: "/a.ts", old_string: "a", new_string: value }], ["connector_create", { upstream: value }], ["self_edit", { task: value }], ["agent_new", { job: value }]] as const) {
        expect(refused(tool, args), tool).toBe(false);
      }
    } finally { unregisterRedactedSecretValue(value, source); }
  });

  // The owner put it in the vault, so it is a secret however short it is.
  it.each(["https://hooks.slack.com/services/T0ABCDEF1/B0ABCDEF2/q7RzLm2Vx9Tb4Kd8Ws3N", "postgres://app:q7RzLm2Vx9Tb4Kd8@h/db", "https://user:hunter2hunter2@h.io", "aB3$kL9@xZ", "aB3kL9xZ7q2", "Tr0ub4dor&3", "Summer2026!", "hunter2x",
    "correct-horse-battery-staple", "PurpleMonkeyDishwasher99", "my-shop-helper"])("%s does not, under a name that does not say it is a setting", (value) => {
    registerRedactedSecretValue(value, VAULT);
    try {
      expect(refused("write", { path: "/a.ts", content: `const p = "${value}";` })).toBe(true);
      // Another entry that calls it a setting does not make it one.
      registerRedactedSecretValue(value, vaultSecretSource("APP_NAME"));
      expect(refused("write", { path: "/a.ts", content: `const p = "${value}";` })).toBe(true);
    } finally { for (const s of [VAULT, vaultSecretSource("APP_NAME")]) unregisterRedactedSecretValue(value, s); }
  });

  it("nor is one read from a project's dotenv file: the project holds it already", () => {
    registerRedactedSecretValue(STORED, envSecretSource("/app/.env"));
    try { expect(refused("write", { path: "/app/compose.yml", content: STORED })).toBe(false); } finally { unregisterRedactedSecretValue(STORED, envSecretSource("/app/.env")); }
  });
});
