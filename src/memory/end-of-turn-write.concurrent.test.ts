/**
 * Two chats that end at the same moment both write USER.md, and the user keeps
 * both changes. applyWrite reads the profile, awaits the dedupe, then
 * overwrites the file, so it takes its turn per memory folder
 * (profile-write-queue.ts); a turn per chat would let both read the same old
 * file and the later overwrite erase the earlier change.
 *
 * Real here: applyWrite, the queue, the write and promotion gates, the files.
 * The dedupe runs for real too, but is first held at the gate below: it is the
 * awaited step between the read and the write, so a write held there has read
 * the profile and not yet written it. The model call is stood in and must
 * never be reached.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { mkdtempSync, mkdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { isAbsolute, join, relative } from "node:path";
import type { EndOfTurnContext, WriteDecisionPayload } from "./end-of-turn-write.js";

/** Writes that have read the profile and wait to write it, in arrival order. */
const held: Array<() => void> = [];
let holding = false;

vi.mock("./personality-confirmed.js", async () => {
  const actual = await vi.importActual<typeof import("./personality-confirmed.js")>("./personality-confirmed.js");
  return {
    ...actual,
    dedupeProfileMarkdownConfirmed: async (content: string) => {
      if (holding) await new Promise<void>((release) => held.push(release));
      return actual.dedupeProfileMarkdownConfirmed(content);
    },
  };
});

const modelCall = vi.fn(async () => null);
vi.mock("../classifiers/classify-with-llm.js", () => ({
  classifyWithLLM: modelCall,
  classifyJson: modelCall,
  classifyYesNo: modelCall,
}));

const { applyWrite } = await import("./end-of-turn-write.js");
const { PERSONALITY_FILES } = await import("./personality.js");

const ABOUT = "# About Me\n\n- Name: Ada Example\n- Location: Springfield\n";
const PROJECTS = "\n## Current Projects\n- Restoring a wooden canoe\n";
const HABITS = "\n## Work Habits\n- Drafts reports on Monday mornings\n";
const PROFILE = ABOUT + PROJECTS + HABITS;

let tempDir: string;

beforeEach(() => {
  tempDir = mkdtempSync(join(tmpdir(), "lax-eot-concurrent-"));
  const underTemp = relative(realpathSync(tmpdir()), realpathSync(tempDir));
  expect(underTemp !== "" && !underTemp.startsWith("..") && !isAbsolute(underTemp)).toBe(true);
  held.length = 0;
  holding = true;
  modelCall.mockClear();
});

afterEach(() => {
  releaseAll();
  rmSync(tempDir, { recursive: true, force: true });
});

/** A memory folder of its own, holding the made-up profile. */
function memoryFolder(name: string): string {
  const dir = join(tempDir, name);
  mkdirSync(dir);
  writeFileSync(join(dir, PERSONALITY_FILES.user), PROFILE, "utf-8");
  return dir;
}

/** The saved profile. A write through the gate drops the file's final newline. */
function profileIn(dir: string): string {
  return readFileSync(join(dir, PERSONALITY_FILES.user), "utf-8");
}

/** One chat's end-of-turn write into a memory folder. */
function endOfTurnWrite(sessionId: string, dir: string, decision: WriteDecisionPayload) {
  const userMessage = "a made-up message";
  const assistantReply = "a made-up reply";
  return applyWrite(decision, {
    sessionId,
    userMessage,
    assistantReply,
    turnMessages: [{ role: "user", content: userMessage }, { role: "assistant", content: assistantReply }],
    // applyWrite asks the index only for its folder.
    memory: { getMemoryDir: () => dir } as unknown as EndOfTurnContext["memory"],
  });
}

function append(content: string): WriteDecisionPayload {
  return { write: true, action: "append", section_heading: null, content };
}

function replaceSection(section_heading: string, content: string): WriteDecisionPayload {
  return { write: true, action: "replace_section", section_heading, content };
}

/** Let every write run until it is held or waiting its turn. Only promises
 *  stand between a write's start and the gate, and all of them settle before
 *  the next setImmediate. */
function runUntilHeldOrWaiting(): Promise<void> {
  return new Promise((resolve) => setImmediate(resolve));
}

/** Let the held writes finish, and any that get their turn after them. */
function releaseAll(): void {
  holding = false;
  for (const release of held.splice(0)) release();
}

/** Start both writes while the first is held between its read and its write. */
async function writeAtTheSameMoment(dir: string, first: WriteDecisionPayload, second: WriteDecisionPayload) {
  const one = endOfTurnWrite("chat-one", dir, first);
  await runUntilHeldOrWaiting();
  expect(held).toHaveLength(1);
  const two = endOfTurnWrite("chat-two", dir, second);
  await runUntilHeldOrWaiting();
  expect(profileIn(dir)).toBe(PROFILE);
  releaseAll();
  return Promise.all([one, two]);
}

describe("applyWrite: two chats ending at the same moment", () => {
  it("both lines added to the same section are kept, and the rest of the profile is untouched", async () => {
    const dir = memoryFolder("shared");

    const results = await writeAtTheSameMoment(
      dir,
      append("- Sorts reports by date"),
      append("- Keeps receipts in a blue folder"),
    );

    expect(results).toEqual([{ ok: true }, { ok: true }]);
    expect(profileIn(dir)).toBe(`${PROFILE}\n- Sorts reports by date\n\n- Keeps receipts in a blue folder`);
    expect(modelCall).not.toHaveBeenCalled();
  });

  it("changes to two different sections are both kept, and the rest of the profile is untouched", async () => {
    const dir = memoryFolder("shared");

    const results = await writeAtTheSameMoment(
      dir,
      replaceSection("Current Projects", "- Building a cedar birdhouse"),
      replaceSection("Work Habits", "- Drafts reports on Friday afternoons"),
    );

    expect(results).toEqual([{ ok: true }, { ok: true }]);
    expect(profileIn(dir)).toBe(
      `${ABOUT}\n## Current Projects\n- Building a cedar birdhouse\n` +
      `\n## Work Habits\n- Drafts reports on Friday afternoons`,
    );
    expect(modelCall).not.toHaveBeenCalled();
  });

  it("a write to another memory folder does not wait for one still in progress", async () => {
    const busy = memoryFolder("busy");
    const other = memoryFolder("other");

    const slow = endOfTurnWrite("chat-one", busy, append("- Sorts reports by date"));
    await runUntilHeldOrWaiting();
    const quick = endOfTurnWrite("chat-two", other, append("- Keeps receipts in a blue folder"));
    await runUntilHeldOrWaiting();
    expect(held).toHaveLength(2);

    const [releaseSlow, releaseQuick] = held.splice(0);
    releaseQuick();
    expect(await quick).toEqual({ ok: true });
    expect(profileIn(other)).toBe(`${PROFILE}\n- Keeps receipts in a blue folder`);
    expect(profileIn(busy)).toBe(PROFILE);

    releaseSlow();
    expect(await slow).toEqual({ ok: true });
    expect(profileIn(busy)).toBe(`${PROFILE}\n- Sorts reports by date`);
  });
});
