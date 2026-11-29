/**
 * A personal agent's helper scripts (Greg, 2026-11-29: Mya's calendar and
 * Trello helpers, run with their keys under the Agents heading, with no shell).
 * The user approves a helper's exact contents; a changed script never runs
 * with the keys. A run gets its own keys and nothing of the server's
 * environment, and its output never shows a key.
 */
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeEach, describe, expect, it } from "vitest";

const dataDir = mkdtempSync(join(tmpdir(), "lax-personal-helpers-"));
process.env.LAX_DATA_DIR = dataDir;

const { SecretsStore, setSecretsStoreSingleton } = await import("../secrets.js");
const { AgentTemplateStore } = await import("../agent-store/index.js");
const { agentBindings } = await import("../session/agent-binding.js");
const { hiddenForSession } = await import("../tool-registry.js");
const personal = await import("./personal.js");
const { parseHelpers, runAgentHelper } = await import("./personal-helpers.js");
const { createPersonalHelperTools } = await import("./personal-helper-tools.js");
const { personalRunTools } = await import("./personal-runs.js");

const scripts = mkdtempSync(join(tmpdir(), "lax-helper-scripts-"));
const store = AgentTemplateStore.getInstance();
const vault = new SecretsStore(mkdtempSync(join(tmpdir(), "lax-helper-vault-")));
setSecretsStoreSingleton(vault);
const SERVER_ONLY = "LAX_TEST_SERVER_ONLY_KEY";
process.env[SERVER_ONLY] = "server-secret-value";

/** A node script that prints its argument, its key and whether it can see the server's own variable. */
function calendarScript(): string {
  const path = join(scripts, "calendar.js");
  writeFileSync(path, `console.log(JSON.stringify({ arg: process.argv[2], key: process.env.GOOGLE_CAL_KEY, server: process.env.${SERVER_ONLY} ?? null }));`);
  return path;
}

let n = 0;
function mya(helpers: unknown[]) {
  const chatId = `chat-mya-${++n}`;
  const agent = personal.createPersonalAgent({ name: `Mya ${n}`, job: "Keep the family calendars.", chatId });
  personal.updatePersonalAgent(agent.id, { helpers });
  return { id: agent.id, chatId };
}

beforeEach(() => vault.set("GOOGLE_CAL_KEY", "g-key-123456789"));
afterAll(() => { delete process.env[SERVER_ONLY]; });

describe("registering a helper", () => {
  it("records the contents the user approved", () => {
    const [helper] = parseHelpers([{ name: "calendar", description: "Reads the calendars", path: calendarScript(), secrets: ["GOOGLE_CAL_KEY"] }]);
    expect(helper.sha256).toMatch(/^[a-f0-9]{64}$/);
    expect(helper.changes).toBe(false);
  });

  it("refuses a key that is not in the vault, a relative path, and a script kind it cannot start", () => {
    expect(() => parseHelpers([{ name: "calendar", description: "x", path: calendarScript(), secrets: ["NOPE"] }])).toThrow(/not in the vault: NOPE/);
    expect(() => parseHelpers([{ name: "calendar", description: "x", path: "calendar.js" }])).toThrow(/full path/);
    const exe = join(scripts, "calendar.exe");
    writeFileSync(exe, "");
    expect(() => parseHelpers([{ name: "calendar", description: "x", path: exe }])).toThrow(/must be a/);
  });
});

describe("running a helper", () => {
  it("hands it its argument and its key, never the server's environment, and blanks the key in its output", async () => {
    const [helper] = parseHelpers([{ name: "calendar", description: "Reads", path: calendarScript(), secrets: ["GOOGLE_CAL_KEY"] }]);
    const run = await runAgentHelper(helper, ["2026-12-01"]);
    expect(run.exitCode).toBe(0);
    const printed = JSON.parse(run.output.trim());
    expect(printed.arg).toBe("2026-12-01");
    expect(printed.key).toBe("[secret GOOGLE_CAL_KEY]");
    expect(printed.server).toBeNull();
    expect(run.output).not.toContain("g-key-123456789");
  });

  it("refuses a script changed after the user approved it", async () => {
    const path = calendarScript();
    const [helper] = parseHelpers([{ name: "calendar", description: "Reads", path, secrets: ["GOOGLE_CAL_KEY"] }]);
    writeFileSync(path, "console.log(process.env.GOOGLE_CAL_KEY)");
    await expect(runAgentHelper(helper, [])).rejects.toThrow(/changed after the user approved it/);
  });
});

describe("the helper tools", () => {
  const [helperRead, helperRun] = createPersonalHelperTools();

  it("an agent holds helper_read for a reading helper and helper_run only for a changing one, in its chat and its runs", () => {
    const { id, chatId } = mya([{ name: "calendar", description: "Reads", path: calendarScript(), secrets: ["GOOGLE_CAL_KEY"] }]);
    expect(hiddenForSession("helper_read", chatId)).toBeUndefined();
    expect(hiddenForSession("helper_run", chatId)).toMatch(/not one of this agent's tools/);
    const tools = personalRunTools(store.get(id) as Parameters<typeof personalRunTools>[0]);
    expect(tools).toContain("helper_read");
    expect(tools).not.toContain("helper_run");
  });

  it("an agent with no helpers holds neither, and has no shell", () => {
    const { chatId } = mya([]);
    for (const tool of ["helper_read", "helper_run", "bash"]) expect(hiddenForSession(tool, chatId), tool).toMatch(/not one of this agent's tools/);
  });

  it("runs only the calling agent's own helper of the tool's kind", async () => {
    const { chatId } = mya([{ name: "calendar", description: "Reads", path: calendarScript(), secrets: ["GOOGLE_CAL_KEY"] }]);
    const ok = await helperRead.execute({ helper: "calendar", args: ["today"], _sessionId: chatId });
    expect(ok.isError).toBeFalsy();
    expect(String(ok.content)).toContain("today");
    const wrongKind = await helperRun.execute({ helper: "calendar", _sessionId: chatId });
    expect(wrongKind.isError).toBe(true);
    const notAgent = await helperRead.execute({ helper: "calendar", _sessionId: "chat-plain" });
    expect(notAgent.isError).toBe(true);
    expect(agentBindings().get("chat-plain")).toBeNull();
  });
});
