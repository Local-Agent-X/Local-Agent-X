// What the user last said word for word on a subject is current on both of their machines once
// these have synced, whatever was saved loosely, judged, swept, undone or carried between them,
// unless an act of their own ended it. Only of a plain fact may something saved later stand
// in its place, proven or not. A rule for the agent stays though they said something else about
// its topic since, which the resolver takes for an update of it; and no sweep or sync ends one of a pair the user is asked about
// for the other without their proof. The steps are random and the same on every run.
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
  [["Avoid emojis", "Avoid emojis"], ["Use emojis", "Use emojis"]],
  [["Always reply in English", "Always reply in English"], ["Reply in German", "Reply in German"]],
];
/** Those whose value may be replaced by a later save that proves nothing. */
const PLAIN = new Set([0, 2]);
/** Rules for the agent, which the user types: nothing said loosely ends one, and of one that opens
 *  with "Never" and names the user nothing but an answer. Any other gives way to what they type later. */
const RULES = 3;
/** On the topic of each rule, and no answer to it. */
const ASIDES: Statement[] = [["Peter loves Spanish music", "I love Spanish music"], ["Peter collects emojis", "I collect emojis"], ["Peter studies German in English", "I study German in English"]];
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
    writeFileSync(join(dir, "memory", "USER.md"), "# About Me\n\n- Name: Peter\n", "utf-8");
    return { dir, memory: new MemoryIndex(dir, { minScore: -1 }), old: name === "b" };
  });
});
afterEach(() => {
  vi.useRealTimers();
  for (const { memory } of machines) memory.close();
  rmSync(root, { recursive: true, force: true });
});

const current = (of: Machine) => of.memory["db"].prepare("SELECT content FROM facts WHERE valid_to IS NULL").pluck().all() as string[];
const subjectOf = (content: string) => {
  const aside = ASIDES.findIndex(([fact]) => fact === content);
  return aside >= 0 ? RULES + aside : SUBJECTS.findIndex((statements) => statements.some(([fact]) => fact === content));
};
/** Says that whatever it is shown on the subject is over. */
const eager: Parameters<typeof sweepSupersededFacts>[2] = async (content, near) => {
  const older = near.find((c) => subjectOf(c.content) === subjectOf(content));
  return older ? { op: "UPDATE", targetId: older.id, reason: "newer" } : { op: "ADD", reason: "new" };
};
type Row = { id: number; content: string; timestamp: number; valid_to: number | null; invalidated_by: number | null; proven_at: number | null; refused_against: string | null; invalidation_reason: string | null };
const rows = (of: Machine) => new Map((of.memory["db"].prepare("SELECT * FROM facts").all() as Row[]).map((row) => [row.id, row]));
let pairsSeen = 0;
/** Of two current facts the user is asked about, neither is ended for the other unproven by what `does`. */
async function pairsStand(of: Machine, does: () => unknown): Promise<void> {
  const before = rows(of);
  await does();
  const after = rows(of);
  const pairs = [...before.values()].flatMap((row) => (JSON.parse(row.refused_against ?? "[]") as number[]).flatMap((other) => [[row.id, other], [other, row.id]]));
  for (const [ended, by] of pairs) {
    if (before.get(ended)?.valid_to !== null || before.get(by)?.valid_to !== null) continue;
    pairsSeen++;
    const now = after.get(ended)!;
    // A correction the user made on the other machine is their act.
    if (now.valid_to !== null && now.invalidated_by === by && !/update_fact$/.test(now.invalidation_reason!)) expect(after.get(by)!.proven_at ?? 0, `"${now.content}" ended for "${after.get(by)!.content}": ${now.invalidation_reason}`).toBeGreaterThanOrEqual(before.get(ended)!.timestamp);
  }
}
const sweep = (of: Machine) => pairsStand(of, async () => {
  await of.memory.sweepRepeatedFacts(50);
  await sweepSupersededFacts(of.memory["db"], true, eager, 50, ["Peter"]);
  // Examine everything again the next time: what may not be ended may never be.
  of.memory["db"].prepare("DELETE FROM meta WHERE key LIKE '%sweep%'").run();
});
const carry = (from: Machine, to: Machine) => pairsStand(to, () => {
  const file = join(root, "sync", "facts.jsonl");
  exportFactsForSync(from.dir, join(root, "sync"));
  if (from.old || to.old) {
    writeFileSync(file, readFileSync(file, "utf-8").split("\n").filter(Boolean).map((line) => {
      const { order_proven_at: _o, judged_said_at: _j, ended_as_of: _e, proven_at: _p, refused_against_keys: _r, ...known } = JSON.parse(line) as Record<string, unknown>;
      return `${JSON.stringify(known)}\n`;
    }).join(""));
  }
  to.memory.close();
  importFactsFromSync(to.dir, join(root, "sync"));
  to.memory = new MemoryIndex(to.dir, { minScore: -1 });
});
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
  /** By subject, what was saved after that without being it. */
  const since = new Map<number, string[]>();
  /** An opposite saved where the other is not known has nobody asked, so it is a plain change too. */
  const note = (subject: number, fact: string, asked: boolean) => subject < RULES && (PLAIN.has(subject) || !asked) && since.set(subject, [...(since.get(subject) ?? []), fact]);
  const steps: string[] = [];
  const holds = (of: Machine, where: string) => {
    for (const [subject, fact] of last) {
      const stands = [fact, ...(since.get(subject) ?? [])];
      expect(current(of).filter((one) => stands.includes(one)), `${where}: "${fact}" is gone\n${steps.slice(-40).join("\n")}`).not.toEqual([]);
    }
  };
  /** An act of the user's: what it ended is no longer theirs to find. */
  const act = async (of: Machine, does: () => unknown) => {
    const before = current(of);
    await does();
    const after = current(of);
    const ended = before.filter((fact) => !after.includes(fact));
    for (const [subject, fact] of last) if (ended.includes(fact) || since.get(subject)?.some((one) => ended.includes(one))) last.delete(subject);
  };
  for (let step = 0; step < STEPS; step++) {
    clock += 60_000;
    vi.setSystemTime(clock);
    const name = next(2);
    const of = machines[name];
    const subject = next(SUBJECTS.length);
    const [fact, exact, back] = SUBJECTS[subject][next(SUBJECTS[subject].length)];
    const kind = next(100);
    const asks = last.has(subject) && current(of).includes(last.get(subject)!);
    const did = (what: string) => steps.push(`${step} ${"ab"[name]} ${what}`);
    if (kind < 4) {
      const [aside, words] = ASIDES[next(ASIDES.length)];
      did(`aside: ${words}`);
      await save(of, "remember", { content: aside }, words);
      const on = subjectOf(aside);
      if (!last.get(on)?.startsWith("Never")) since.set(on, [aside, ...SUBJECTS[on].map(([one]) => one)]);
    } else if (kind < 30) {
      did(`exact: ${exact}`);
      await save(of, "remember", { content: fact }, exact);
      last.set(subject, fact);
      since.delete(subject);
      expect(current(of), steps.slice(-40).join("\n")).toContain(fact);
    } else if (kind < 45) {
      did(`loose: ${fact}`);
      await save(of, "remember", { content: fact }, `my wife says ${exact}`);
      note(subject, fact, asks);
    } else if (kind < 55 && back) {
      did(`judged: ${back}`);
      await save(of, "remember", { content: fact }, back);
      note(subject, fact, asks);
    } else if (kind < 75) {
      did("sweep");
      await sweep(of);
    } else if (kind < 88) {
      did("sync");
      for (const [from, to] of [[0, 1], [1, 0], [0, 1]]) await carry(machines[from], machines[to]);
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
      note(subject, fact, asks);
    }
  }
  for (const each of machines) await sweep(each);
  for (const [from, to] of [[0, 1], [1, 0], [0, 1]]) await carry(machines[from], machines[to]);
  for (const each of machines) holds(each, "at the end");
  expect(pairsSeen).toBeGreaterThan(0);
}, 60_000);
