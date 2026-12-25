// A file the model writes: a secret the vault or the app holds, byte for byte,
// is refused whichever tool writes it. Anything that merely looks like a key is
// saved without a question: saving sends nothing off the machine, and the
// question is asked where the content would leave (the egress guard, the
// publish gate).
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
import type { ToolDefinition } from "../types.js";
import { appSecretSource, registerRedactedSecretValue, unregisterRedactedSecretValue, vaultSecretSource } from "../security/secrets/index.js";
import { TOOL_POLICIES } from "../tool-policy/tool-policies.data.js";
import { TOOL_PATH_ARGS } from "../tool-registry.js";
import { collectRuntimeTools } from "../tools/runtime-tool-names.js";
import { editTool } from "../tools/edit-tools.js";
import { writeTool } from "../tools/read-write-tools.js";
import { setAriRequired } from "../ari-kernel/state.js";
import { SecurityLayer } from "../security/index.js";
import { dispatchOne } from "./dispatch-one.test-helper.js";
import { heldSecretWriteGate, writesHeldSecret, writesText } from "./held-secret-write-gate.js";
import { makeCtx } from "./capability-class-gates.test-helper.js";

const STORED = "vT9qL2xW7mK4pR8nZ3cY6bH1";
const VAULT = vaultSecretSource("TV_TEST_KEY");
const HELD_BY_APP = appSecretSource("operator-token");
const refused = (tool: string, args: Record<string, unknown>) => writesHeldSecret(tool, args);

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

  it("a call of the same tool that writes nothing is not judged", () => {
    registerRedactedSecretValue(STORED, VAULT);
    expect(refused("spreadsheet", { action: "read", file_path: "/a.xlsx", range: STORED })).toBe(false);
    expect(refused("delete_file", { path: `/app/${STORED}` })).toBe(false);
  });
});

describe("every tool that writes a file is judged", () => {
  // A tool whose row says it changes things in the workspace, and that writes
  // no path and is not `writesFiles`, says here why its text needs no look.
  const NOT_JUDGED: Record<string, string> = Object.fromEntries(Object.entries({
    "its text goes to the owner, an app or a service, never to a file: the outbound guard judges what leaves": [
      "show_card", "email_mark", "email_draft", "email_setup", "calendar_create_event", "clipboard_write", "generate_image", "edit_image", "generate_video",
    ],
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
      "sidebar_unpin", "sidebar_clear", "setting", "restart", "session_start",
    ],
    "a row in a database": ["sql_query", "ari_database", "ari_sqlite"],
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

  it("each tool that changes the workspace is judged, or says why not", () => {
    const missing = [...tools.keys()].filter((name) => {
      const row = TOOL_POLICIES[name];
      return row?.risk === "workspace-write" && !row.writesFiles && !(TOOL_PATH_ARGS[name] ?? []).some((s) => s.action !== "read") && !NOT_JUDGED[name];
    });
    expect(missing, "give the row `writesFiles: true`, or say in NOT_JUDGED why its text needs no look").toEqual([]);
    expect(Object.keys(NOT_JUDGED).filter((name) => !tools.has(name) || TOOL_POLICIES[name]?.writesFiles), "stale").toEqual([]);
    for (const [name, row] of Object.entries(TOOL_POLICIES)) if (row.writesFiles) expect(refused(name, { any: [STORED] }), name).toBe(true);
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
