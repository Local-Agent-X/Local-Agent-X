/**
 * A personal agent's helper scripts (Greg, 2026-11-29: Mya's calendar and
 * Trello helpers, run with their keys under the Agents heading, with no shell).
 * The user approves a helper's exact contents; a changed script never runs
 * with the keys. A run gets its own keys and nothing of the server's
 * environment, and its output never shows a key.
 */
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, symlinkSync, writeFileSync } from "node:fs";
import { rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as realDelay } from "node:timers/promises";
import { afterAll, beforeEach, describe, expect, it, onTestFinished, vi } from "vitest";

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
const { storeUpload } = await import("../server/upload-store.js");
const { applyResultTaintPolicy, setPreExecuteTaintFloor } = await import("../tool-execution/sensitive-read-taint.js");
const { clearExternalIngestion, hasExternalIngestion } = await import("../data-lineage/external.js");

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

/** A script that leaves a file behind when it runs, so a test can see whether it did. */
function markingScript(name: string): { path: string; marker: string } {
  const path = join(scripts, `${name}.cjs`);
  const marker = join(scripts, `${name}.ran`);
  writeFileSync(path, `require("node:fs").writeFileSync(${JSON.stringify(marker)}, ""); console.log("${name} ran");`);
  return { path, marker };
}

/** Whether the process still exists. */
function isAlive(pid: number): boolean {
  try { process.kill(pid, 0); return true; } catch (e) {
    return (e as NodeJS.ErrnoException).code !== "ESRCH";
  }
}

/** Wait in real time, up to `ms`, for `check` to hold; whether it did. */
async function holdsWithin(ms: number, check: () => boolean): Promise<boolean> {
  const end = performance.now() + ms;
  while (!check()) {
    if (performance.now() > end) return false;
    await realDelay(20);
  }
  return true;
}

let n = 0;
function mya(helpers: unknown[]) {
  const chatId = `chat-mya-${++n}`;
  const agent = personal.createPersonalAgent({ name: `Mya ${n}`, job: "Keep the family calendars.", chatId });
  personal.updatePersonalAgent(agent.id, { helpers });
  return { id: agent.id, chatId };
}

beforeEach(() => vault.set("GOOGLE_CAL_KEY", "g-key-123456789"));
afterAll(async () => {
  delete process.env[SERVER_ONLY];
  // Windows can hold a script's folder a moment after its process ends.
  await rm(scripts, { recursive: true, force: true, maxRetries: 8, retryDelay: 100 });
});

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

// An attached .mjs or .py is an ordinary attachment (people ask about their
// code), stored under uploads; the place, not the name, is what makes it no helper.
describe("a file that arrived is never a helper", () => {
  const uploads = join(dataDir, "uploads");
  mkdirSync(uploads, { recursive: true });
  const asHelper = (path: string) => parseHelpers([{ name: "calendar", description: "x", path }]);

  it("refuses an uploaded script, whoever names it, by its path or through a link", () => {
    for (const ext of ["mjs", "cjs", "py"]) {
      const stored = storeUpload(uploads, `attached.${ext}`, Buffer.from(`// ${ext}`));
      if (!stored.ok) throw new Error(stored.error);
      expect(() => asHelper(join(dataDir, stored.file.url)), ext).toThrow(/the app's own data folder, where attachments arrive/);
    }
    writeFileSync(join(uploads, "linked.mjs"), "");
    const link = join(scripts, "looks-like-mine");
    symlinkSync(uploads, link, "junction");
    expect(() => asHelper(join(link, "linked.mjs"))).toThrow(/the app's own data folder/);
  });

  it("refuses a script anywhere else in the app's data folder", () => {
    writeFileSync(join(dataDir, "config-helper.mjs"), "");
    expect(() => asHelper(join(dataDir, "config-helper.mjs"))).toThrow(/the app's own data folder/);
  });

  it("does not run one already on record, as another computer's sync could leave", async () => {
    const path = join(uploads, "synced.cjs");
    const marker = join(scripts, "synced.ran");
    writeFileSync(path, `require("node:fs").writeFileSync(${JSON.stringify(marker)}, "");`);
    const sha256 = createHash("sha256").update(readFileSync(path)).digest("hex");
    await expect(runAgentHelper({ name: "synced", description: "x", path, sha256, secrets: [], changes: false }, [])).rejects.toThrow(/the app's own data folder/);
    expect(existsSync(marker)).toBe(false);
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

  it("a failed helper marks the chat as having read outside content when its output is in the result, and only then", async () => {
    const script = (name: string, body: string) => {
      const path = join(scripts, `${name}.cjs`);
      writeFileSync(path, body);
      return { name, description: "Reads", path };
    };
    const { chatId } = mya([
      script("says-why", 'console.log("the calendar service said: green umbrella"); process.exitCode = 3;'),
      script("says-nothing", "process.exitCode = 3;"),
    ]);
    const marks = async (helper: string): Promise<{ text: string; marked: boolean }> => {
      clearExternalIngestion(chatId);
      const args = { helper, _sessionId: chatId };
      const result = await helperRead.execute(args);
      expect(result.isError).toBe(true);
      applyResultTaintPolicy("helper_read", args, chatId, result, setPreExecuteTaintFloor("helper_read", args, chatId));
      return { text: String(result.content), marked: hasExternalIngestion(chatId) };
    };
    expect(await marks("says-why")).toEqual({ text: expect.stringContaining("green umbrella"), marked: true });
    expect(await marks("says-nothing")).toEqual({ text: expect.stringContaining("(no output)"), marked: false });
    expect(await marks("not-there")).toEqual({ text: expect.stringContaining("No helper named"), marked: false });
    clearExternalIngestion(chatId);
  });

  it("an agent with both kinds reads only through helper_read and changes only through helper_run", async () => {
    const reading = markingScript("list-events");
    const changing = markingScript("add-event");
    const { chatId } = mya([
      { name: "list-events", description: "Reads", path: reading.path },
      { name: "add-event", description: "Adds an event", path: changing.path, changes: true },
    ]);

    const refusedRead = await helperRead.execute({ helper: "add-event", _sessionId: chatId });
    expect(refusedRead.isError).toBe(true);
    expect(String(refusedRead.content)).toContain('No helper named "add-event" for helper_read. Yours: list-events (');
    expect(existsSync(changing.marker), "the changing script ran under helper_read").toBe(false);

    const refusedRun = await helperRun.execute({ helper: "list-events", _sessionId: chatId });
    expect(refusedRun.isError).toBe(true);
    expect(String(refusedRun.content)).toContain('No helper named "list-events" for helper_run. Yours: add-event.');
    expect(existsSync(reading.marker), "the reading script ran under helper_run").toBe(false);

    const read = await helperRead.execute({ helper: "list-events", _sessionId: chatId });
    expect(read.isError).toBeFalsy();
    expect(String(read.content)).toContain("list-events ran");
    expect(existsSync(reading.marker)).toBe(true);

    const changed = await helperRun.execute({ helper: "add-event", _sessionId: chatId });
    expect(changed.isError).toBeFalsy();
    expect(String(changed.content)).toContain("add-event ran");
    expect(existsSync(changing.marker)).toBe(true);
  });

  it("stops a helper that hangs past two minutes and tells the agent so", { timeout: 10_000 }, async () => {
    const path = join(scripts, "hangs.cjs");
    const pidFile = join(scripts, "hangs.pid");
    // It outlives the test many times over, yet ends by itself if even the cleanup below cannot run.
    writeFileSync(path, `require("node:fs").writeFileSync(${JSON.stringify(pidFile)}, process.pid + "\\n"); setTimeout(() => {}, 60_000);`);
    const { chatId } = mya([{ name: "hangs", description: "Reads", path }]);
    const writtenPid = () => (existsSync(pidFile) ? /^(\d+)\n$/.exec(readFileSync(pidFile, "utf8"))?.[1] : undefined);
    onTestFinished(() => {
      vi.useRealTimers();
      const pid = Number(writtenPid());
      if (pid && isAlive(pid)) process.kill(pid, "SIGKILL");
    });

    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    const call = helperRead.execute({ helper: "hangs", _sessionId: chatId });
    expect(await holdsWithin(5_000, () => writtenPid() !== undefined), "the script never started").toBe(true);
    const pid = Number(writtenPid());
    expect(isAlive(pid)).toBe(true);

    vi.advanceTimersByTime(120_000);
    const result = await call;
    expect(result.isError).toBe(true);
    expect(result.metadata).toMatchObject({ helper: "hangs", timedOut: true });
    expect(String(result.content)).toContain("it was stopped after running too long");
    expect(await holdsWithin(2_000, () => !isAlive(pid)), "the script is still running").toBe(true);
  });
});
