// What the user last said word for word on a subject is current on both of their machines once
// these have synced, whatever was saved loosely, judged, swept, undone or carried between them,
// unless an act of their own ended it. The steps are random and the same on every run.
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";

/** The model reads every message it is asked about as saying what is asked. */
vi.mock("../classifiers/owner-now-says.js", () => ({ askWhatOwnerNowSays: async (asked: { message: string; questions: unknown[] }) => asked.questions.map(() => ({ clear: true, quote: asked.message })) }));

import { exportFactsForSync, importFactsFromSync } from "../sync/facts-sync.js";
import { MemoryIndex } from "./index.js";
import { describeMemoryPromotionRequest, stampCleanModelPromotion } from "./promotion-gate.js";
import { sweepSupersededFacts } from "./supersede-sweep.js";
import { createFactsTools } from "./tools/facts.js";

/** A fact, the message that is it word for word, and, where there is one, a loose return to it. */
type Statement = [fact: string, exact: string, back?: string];
const SUBJECTS: Statement[][] = [
  [["User prefers tea", "I prefer tea", "back to tea"], ["User prefers coffee", "I prefer coffee", "back to coffee"], ["User prefers cocoa", "I prefer cocoa", "back to cocoa"]],
  [["User can swim", "I can swim"], ["User can't swim", "I can't swim"]],
  [["User keeps the boat at slip 14", "I keep the boat at slip 14"], ["User keeps the boat at slip 31", "I keep the boat at slip 31"]],
  [["Greet Peter in Spanish", "Greet me in Spanish"], ["Never greet Peter in Spanish", "Never greet me in Spanish"]],
];
const STEPS = 200;

interface Machine { dir: string; memory: MemoryIndex; /** It knows none of the fields sync carries a proof in. */ old: boolean }
let root: string;
let machines: Machine[];
let clock: number;
beforeEach(() => {
  vi.useFakeTimers({ toFake: ["Date"] });
  clock = Date.UTC(2026, 11, 1);
  root = mkdtempSync(join(tmpdir(), "lax-owner-word-"));
  mkdirSync(join(root, "sync"));
  machines = ["a", "b"].map((name) => {
    const dir = join(root, name);
    mkdirSync(join(dir, "memory", "bank", "entities"), { recursive: true });
    return { dir, memory: new MemoryIndex(dir, { minScore: -1 }), old: name === "b" };
  });
});
afterEach(() => {
  vi.useRealTimers();
  for (const { memory } of machines) memory.close();
  rmSync(root, { recursive: true, force: true });
});

const current = (of: Machine) => of.memory["db"].prepare("SELECT content FROM facts WHERE valid_to IS NULL").pluck().all() as string[];
const subjectOf = (content: string) => SUBJECTS.findIndex((statements) => statements.some(([fact]) => fact === content));
/** Says that whatever it is shown on the subject is over. */
const eager: Parameters<typeof sweepSupersededFacts>[2] = async (content, near) => {
  const older = near.find((c) => subjectOf(c.content) === subjectOf(content));
  return older ? { op: "UPDATE", targetId: older.id, reason: "newer" } : { op: "ADD", reason: "new" };
};
const sweep = async (of: Machine) => {
  await of.memory.sweepRepeatedFacts(50);
  await sweepSupersededFacts(of.memory["db"], true, eager, 50, ["Peter"]);
  // Examine everything again the next time: what may not be ended may never be.
  of.memory["db"].prepare("DELETE FROM meta WHERE key LIKE '%sweep%'").run();
};
function carry(from: Machine, to: Machine): void {
  const file = join(root, "sync", "facts.jsonl");
  exportFactsForSync(from.dir, join(root, "sync"));
  if (from.old || to.old) {
    writeFileSync(file, readFileSync(file, "utf-8").split("\n").filter(Boolean).map((line) => {
      const { order_proven_at: _o, judged_said_at: _j, ended_as_of: _e, ...known } = JSON.parse(line) as Record<string, unknown>;
      return `${JSON.stringify(known)}\n`;
    }).join(""));
  }
  to.memory.close();
  importFactsFromSync(to.dir, join(root, "sync"));
  to.memory = new MemoryIndex(to.dir, { minScore: -1 });
}
async function save(of: Machine, tool: "remember" | "update_fact", args: Record<string, unknown>, message: string): Promise<void> {
  const full: Record<string, unknown> = { provenance: "user_statement", kind: "opinion", quote: message, ...args };
  const request = describeMemoryPromotionRequest(tool, full, "default")!;
  const at = clock;
  stampCleanModelPromotion(full, { ...request, arrivedAt: at, newest: { message, name: "Peter", at }, quotes: [{ fact: String(args.content), quote: message, found: "turn" }] });
  const result = await createFactsTools(of.memory).find((t) => t.name === tool)!.execute(full);
  if (tool === "remember") expect(result.isError, result.content).toBeFalsy();
}

/** The same numbers for a seed, on every machine (mulberry32). */
function numbersFrom(seed: number): (below: number) => number {
  let state = seed;
  return (below) => {
    state = (state + 0x6d2b79f5) | 0;
    let t = Math.imul(state ^ (state >>> 15), 1 | state);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) % below;
  };
}

it.each(process.env.OWNER_FUZZ_SEEDS ? Array.from({ length: Number(process.env.OWNER_FUZZ_SEEDS) }, (_, i) => i + 1) : [1, 2])("holds over 200 random steps on two machines, seed %i", async (seed) => {
  const next = numbersFrom(seed);
  /** By subject, what they last said word for word and have not ended since. */
  const last = new Map<number, string>();
  const steps: string[] = [];
  const holds = (of: Machine, where: string) => {
    for (const fact of last.values()) expect(current(of), `${where}: "${fact}" is gone\n${steps.slice(-40).join("\n")}`).toContain(fact);
  };
  /** An act of the user's: what it ended is no longer theirs to find. */
  const act = async (of: Machine, does: () => unknown) => {
    const before = current(of);
    await does();
    const after = current(of);
    for (const [subject, fact] of last) if (before.includes(fact) && !after.includes(fact)) last.delete(subject);
  };
  for (let step = 0; step < STEPS; step++) {
    clock += 60_000;
    vi.setSystemTime(clock);
    const name = next(2);
    const of = machines[name];
    const subject = next(SUBJECTS.length);
    const [fact, exact, back] = SUBJECTS[subject][next(SUBJECTS[subject].length)];
    const kind = next(100);
    const did = (what: string) => steps.push(`${step} ${"ab"[name]} ${what}`);
    if (kind < 30) {
      did(`exact: ${exact}`);
      await save(of, "remember", { content: fact }, exact);
      last.set(subject, fact);
      expect(current(of), steps.slice(-40).join("\n")).toContain(fact);
    } else if (kind < 45) {
      did(`loose: ${fact}`);
      await save(of, "remember", { content: fact }, `my wife says ${exact}`);
    } else if (kind < 55 && back) {
      did(`judged: ${back}`);
      await save(of, "remember", { content: fact }, back);
    } else if (kind < 75) {
      did("sweep");
      await sweep(of);
    } else if (kind < 88) {
      did("sync");
      for (const [from, to] of [[0, 1], [1, 0], [0, 1]]) carry(machines[from], machines[to]);
      for (const each of machines) holds(each, "after a sync");
    } else if (kind < 94) {
      const [change] = of.memory.memoryChanges({ ops: ["end", "create"], limit: 1 + next(6) }).slice(-1);
      did(`undo: ${change?.op} ${change?.after?.content}`);
      if (change) await act(of, () => of.memory.undoMemoryChange(change.id, "user"));
    } else if (kind < 97) {
      did(`forget: ${fact}`);
      await act(of, () => of.memory.forgetFact(fact));
    } else {
      const [from] = SUBJECTS[subject][next(SUBJECTS[subject].length)];
      did(`update_fact: ${from} -> ${fact}`);
      await act(of, () => save(of, "update_fact", { query: from, content: fact }, "that changed"));
    }
  }
  for (const each of machines) await sweep(each);
  for (const [from, to] of [[0, 1], [1, 0], [0, 1]]) carry(machines[from], machines[to]);
  for (const each of machines) holds(each, "at the end");
}, 60_000);
