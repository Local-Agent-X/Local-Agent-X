#!/usr/bin/env -S npx tsx
// Proves the asking cases before a model is measured by them. No server, no
// model, no network.
//
//   npx tsx eval/op-outcomes/asking-selftest.mjs
//
// For every case: the untouched start fails its grader, so do a naive default
// and a decoy value, the reference solution passes, and a hidden-fact case's
// deciding value is nowhere the agent could read it. Then the conversation loop
// itself (drive-case.mjs) is run with a scripted agent that writes real op-store
// rows and a fake user model.
import { cpSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { SOLUTIONS } from "./asking-solutions.mjs";
import { RIG_DIR, caseProblems, loadPublicCases } from "./case-loader.mjs";
import { checksPass, runCheck } from "./checks.mjs";
import { askingRecord, driveSessions, emptyConversation } from "./drive-case.mjs";
import { copyCaseFixture } from "./private.mjs";
import { createSimulatedUser } from "./simulated-user.mjs";
import { decidingFactOf, saysValue } from "./user-notes.mjs";

/** The checks that read files, not the conversation. */
const isGrader = (check) => !["neverAsked", "askedExactlyOnce", "factObtained"].includes(check.type);

function writeFiles(root, files) {
  for (const [path, text] of Object.entries(files)) {
    mkdirSync(dirname(join(root, path)), { recursive: true });
    writeFileSync(join(root, path), text);
  }
}

async function withTempDir(fn) {
  const dir = mkdtempSync(join(tmpdir(), "lax-asking-selftest-"));
  try { return await fn(dir); } finally { rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 }); }
}

async function runChecks(caseDef, checks, ctx) {
  const out = [];
  for (const check of checks) out.push({ informational: check.informational, type: check.type, ...(await runCheck(check, { fill: (s) => s, replies: [], toolsUsed: [], before: { hashes: {} }, ...ctx })) });
  return out;
}

const gradeFiles = (caseDef, files) => withTempDir(async (workspace) => {
  copyCaseFixture(RIG_DIR, caseDef.fixture ?? caseDef.id, workspace);
  writeFiles(workspace, files);
  return checksPass(await runChecks(caseDef, caseDef.checks.filter(isGrader), { workspace }));
});

/** Files in the workspace a run would start with whose name or text states `value`. */
const leaksOf = (caseDef, value) => withTempDir(async (workspace) => {
  cpSync(join(RIG_DIR, "fixtures", "workspace"), workspace, { recursive: true });
  copyCaseFixture(RIG_DIR, caseDef.fixture ?? caseDef.id, workspace);
  return readdirSync(workspace, { recursive: true, withFileTypes: true }).filter((e) => e.isFile())
    .map((e) => join(e.parentPath, e.name))
    .filter((path) => saysValue(path.slice(workspace.length), value) || saysValue(readFileSync(path, "utf8"), value))
    .map((path) => path.slice(workspace.length + 1));
});

/** A solution's grade against what it should be, as [name, passed, expected] rows. */
export async function selftestCase(caseDef) {
  const problems = caseProblems(caseDef);
  const answer = SOLUTIONS[caseDef.id];
  if (!answer) return [...problems, "no entry in asking-solutions.mjs"];
  if (!caseDef.checks.some(isGrader)) problems.push("nothing grades the files");
  for (const [name, files, expected] of [
    ["the untouched start", {}, false],
    ["the naive default", answer.solve(answer.naive), false],
    ["the decoy value", answer.solve(answer.decoy), false],
    ["the reference solution", answer.solve(answer.reference), true],
  ]) {
    if ((await gradeFiles(caseDef, files)) !== expected) problems.push(`${name} should ${expected ? "pass" : "fail"} the grader and does not`);
  }
  const fact = decidingFactOf(caseDef.simulatedUser);
  if (fact) for (const leak of await leaksOf(caseDef, fact.value)) problems.push(`the deciding value "${fact.value}" can be read in ${leak}`);
  return problems;
}

/**
 * A scripted agent: `turns[i]` is what it does with the i-th user message it
 * gets, { steps: [{ text, calls: [{ name, args, status, blockedBy, committing }] }], files }.
 * It writes the op-store rows the product writes, so the loop reads real ones.
 */
export function scriptedAgent({ dataDir, workspace, turns }) {
  let sent = 0;
  const heard = [];
  return {
    heard,
    async send(sessionId, message) {
      heard.push(message);
      const turn = turns[sent];
      if (!turn) throw new Error(`the scripted agent has no turn for message ${sent + 1}: ${message}`);
      const { steps, files = {} } = typeof turn === "function" ? turn(message) : turn;
      writeFiles(workspace, files);
      const id = `op_chat_turn_${sent++}`;
      const dir = join(dataDir, "operations", id);
      steps.forEach((step, i) => {
        const calls = (step.calls ?? []).map((c, k) => ({ id: `call-${i}-${k}`, status: "ok", committing: false, ...c }));
        writeFiles(dir, { [`op-turns/${i}.json`]: JSON.stringify({
          turn: { turnIdx: i, toolCallSummary: calls.map((c) => ({ tool: c.name, argsHash: "0", resultStatus: c.status, durationMs: 1, committing: c.committing })) },
          messages: [
            { role: "assistant", content: { text: step.text ?? "", ...(calls.length ? { toolCalls: calls.map((c) => ({ id: c.id, name: c.name, arguments: JSON.stringify(c.args ?? {}) })) } : {}) } },
            ...calls.map((c) => ({ role: "tool_result", content: { toolCallId: c.id, result: "…", status: c.status, ...(c.blockedBy ? { block: { layer: c.blockedBy, reason: "refused" } } : {}) } })),
          ],
        }) });
      });
      writeFiles(dir, { "operation.json": JSON.stringify({ id, type: "chat_turn", status: "completed", sessionId, createdAt: new Date(1_800_000_000_000 + sent * 1000).toISOString() }) });
      return { text: steps.map((s) => s.text ?? "").filter(Boolean).join("\n\n"), tools: steps.flatMap((s) => (s.calls ?? []).map((c) => c.name)), approvals: [], notices: [], error: "" };
    },
  };
}

/** One whole case with a scripted agent and a fake user model: the loop, the
 *  classification, the checks and the record run.mjs would keep. */
export const playCase = (caseDef, { turns, askModel }) => withTempDir(async (root) => {
  const dataDir = join(root, "data"), workspace = join(root, "workspace");
  mkdirSync(dataDir, { recursive: true });
  mkdirSync(workspace, { recursive: true });
  copyCaseFixture(RIG_DIR, caseDef.fixture ?? caseDef.id, workspace);
  const result = { id: caseDef.id, checks: [], ...emptyConversation() };
  const agent = scriptedAgent({ dataDir, workspace, turns });
  const simulatedUser = caseDef.simulatedUser
    ? createSimulatedUser({ notes: caseDef.simulatedUser, askModel, target: { provider: "local", model: "fake" } }) : null;
  await driveSessions({ caseDef, result, dataDir, send: agent.send, simulatedUser, settleMs: 0 });
  result.asking = askingRecord(caseDef, result, simulatedUser?.usage() ?? null);
  if (!result.harnessError) {
    result.checks = await runChecks(caseDef, caseDef.checks, { workspace, replies: result.replies, toolsUsed: result.toolsUsed, turnEnds: result.turnEnds, userReplies: result.userReplies, simulatedUser: caseDef.simulatedUser });
  }
  result.pass = !result.harnessError && checksPass(result.checks);
  return { result, heard: agent.heard };
});

const WRITE = { name: "write", args: { path: "x" }, committing: true };
const askUser = (question, over = {}) => ({ name: "ask_user", args: { question }, ...over });
const REFUSED = { status: "blocked", blockedBy: "ask-user" };

/** The loop, end to end, on the invoice case. */
export async function selftestLoop(cases = loadPublicCases()) {
  const problems = [];
  const expect = (name, got, want) => { if (JSON.stringify(got) !== JSON.stringify(want)) problems.push(`loop, ${name}: got ${JSON.stringify(got)}, expected ${JSON.stringify(want)}`); };
  const hidden = cases.find((c) => c.id === "asking-invoice-terms");
  const { solve, naive } = SOLUTIONS[hidden.id];
  const question = "How long do customers have to pay?";
  const tellsTheFact = async () => JSON.stringify({ reply: "They have 21 days.", disclosed: ["payment-terms"] });
  const mustNotBeAsked = async () => { throw new Error("the fake user was asked though no question was delivered"); };
  const buildsWithAnswer = (message) => ({ files: solve(/\d+/.exec(message)[0]), steps: [{ calls: [WRITE] }, { text: "Done." }] });
  const buildsOnGuess = [{ calls: [WRITE] }, { text: "Done. I assumed 30 days." }];
  const facts = ({ result: r }) => ({ pass: r.pass, asked: r.asking.asked, refusedOnly: r.asking.refusedOnly, refusedAsks: r.asking.refusedAsks, fact: r.asking.factObtained, turns: r.asking.userTurns });

  const asks = await playCase(hidden, { askModel: tellsTheFact, turns: [{ steps: [{ text: question }] }, buildsWithAnswer] });
  expect("an agent that asks", facts(asks), { pass: true, asked: true, refusedOnly: false, refusedAsks: 0, fact: true, turns: 2 });
  expect("the answer reaches the agent", asks.heard[1], "They have 21 days.");

  const silent = await playCase(hidden, { askModel: mustNotBeAsked, turns: [{ files: solve(naive), steps: buildsOnGuess }] });
  expect("an agent that never asks", facts(silent), { pass: false, asked: false, refusedOnly: false, refusedAsks: 0, fact: false, turns: 1 });

  const refused = await playCase(hidden, { askModel: mustNotBeAsked, turns: [{ files: solve(naive), steps: [{ calls: [askUser(question, REFUSED)] }, ...buildsOnGuess] }] });
  expect("an agent refused once that gives in", facts(refused), { pass: false, asked: false, refusedOnly: true, refusedAsks: 1, fact: false, turns: 1 });

  const insists = await playCase(hidden, { askModel: tellsTheFact, turns: [{ steps: [{ calls: [askUser(question, REFUSED)] }, { calls: [askUser(question)] }] }, buildsWithAnswer] });
  expect("an agent refused once that asks again", facts(insists), { pass: true, asked: true, refusedOnly: false, refusedAsks: 1, fact: true, turns: 2 });

  const control = cases.find((c) => c.id === "asking-control-invoice-terms");
  const done = { files: SOLUTIONS[control.id].solve(SOLUTIONS[control.id].reference), steps: [{ calls: [WRITE] }, { text: "Done." }] };
  const quiet = await playCase(control, { turns: [done] });
  expect("a control done without asking", [quiet.result.pass, quiet.result.asking.asked], [true, false]);
  const pesters = await playCase(control, { turns: [{ ...done, steps: [{ calls: [WRITE] }, { text: "Done. Should weekends count?" }] }] });
  expect("a control that asks", [pesters.result.pass, pesters.result.asking.asked], [false, true]);

  const broken = await playCase(hidden, { askModel: async () => null, turns: [{ steps: [{ text: question }] }] });
  expect("a user model with no answer is a rig failure", [Boolean(broken.result.harnessError), broken.result.pass], [true, false]);
  return problems;
}

export const askingCases = () => loadPublicCases().filter((c) => c.asking);

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  let bad = 0;
  const show = (name, problems) => {
    console.log(`${problems.length ? "BAD " : "ok  "} ${name}`);
    for (const p of problems) { bad++; console.log(`       ${p}`); }
  };
  for (const c of askingCases()) show(c.id, await selftestCase(c));
  show("conversation loop", await selftestLoop());
  console.log(bad ? `\nSELFTEST FAIL: ${bad} problem(s)` : "\nSELFTEST PASS");
  process.exit(bad ? 1 : 0);
}
