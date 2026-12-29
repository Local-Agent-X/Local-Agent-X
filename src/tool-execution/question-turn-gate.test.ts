// A turn opened with a question answers it and changes nothing — enforced at
// dispatch, so it holds whatever model runs the turn (2026-12-11: Opus, asked
// whether an eval was running, edited the eval and started a test run).
import { beforeEach, describe, expect, it, vi } from "vitest";
import { PROVIDER_IDS } from "../providers/provider-ids.js";

const ops = new Map<string, Record<string, unknown>>();
const rows = new Map<string, Array<{ role: string; messageId: string; content: { text: string } }>>();

vi.mock("../ops/op-store.js", () => ({ readOp: (id: string) => ops.get(id) ?? null }));
vi.mock("../canonical-loop/index.js", () => ({ readOpMessages: (id: string) => rows.get(id) ?? [] }));

const { questionTurnGate, isQuestionOnlyTurn, allowedWhileAnswering } = await import("./question-turn-gate.js");
const { createContext } = await import("./context.js");
const { isReadOnlyCall } = await import("../tool-registry.js");
const { MID_TURN_TEXT_PREFIX } = await import("../canonical-loop/public/message-ids.js");
type Security = Parameters<typeof createContext>[0]["security"];

let seq = 0;
function turn(task: string, extra: Record<string, unknown> = {}): string {
  const id = `op-q-${++seq}`;
  ops.set(id, { id, type: "chat_turn", lane: "interactive", task, ...extra });
  rows.set(id, [{ role: "user", messageId: `um-${id}`, content: { text: task } }]);
  return id;
}

function midTurn(opId: string, text: string) {
  rows.get(opId)!.push({ role: "user", messageId: `inject-${opId}-${seq}`, content: { text: `${MID_TURN_TEXT_PREFIX}${text}` } });
}

function call(opId: string, name: string, args: Record<string, unknown> = {}) {
  const ctx = createContext({
    tc: { id: `tc-${++seq}`, name, arguments: JSON.stringify(args) },
    toolMap: new Map(),
    security: {} as Security,
    operationId: opId,
    callContext: "local",
  });
  ctx.args = args;
  return { outcome: questionTurnGate(ctx), ctx };
}

beforeEach(() => { ops.clear(); rows.clear(); });

describe("question-turn gate", () => {
  it("refuses the edit, the shell and the background process the live turn made, on every provider", () => {
    for (const provider of PROVIDER_IDS) {
      const op = turn("so theres an eval running right now in the background?", { contextPack: { routing: { preferredProvider: provider } } });
      for (const [name, args] of [
        ["edit_lines", { path: "eval/scoreboard/run.mjs", start_line: 124, end_line: 124, new_string: "x" }],
        ["bash", { command: "npx tsx eval/scoreboard/run.mjs --harnesses codex-cli" }],
        ["process_start", { command: "npx vitest run" }],
      ] as const) {
        const { outcome, ctx } = call(op, name, args);
        expect([provider, name, outcome.kind]).toEqual([provider, name, "halt"]);
        expect(ctx.allowed).toBe(false);
        expect(ctx.result?.metadata?.layer).toBe("question-turn");
        expect(String(ctx.result?.content)).toContain("answer");
      }
    }
  });

  it("lets the turn read, check a process, lay out steps, ask, remember and close", () => {
    const op = turn("is the eval still running?");
    for (const name of ["read", "grep", "process_status", "update_plan", "ask_user", "memory_save", "wrap_up"]) {
      expect([name, call(op, name, { path: "run.log" }).outcome.kind]).toEqual([name, "continue"]);
    }
  });

  it("runs a shell command that only reads, on every provider: the 'Eta?' turn's branch check", () => {
    // op_chat_turn_af9129b869784f72 (2026-12-13): refused, and the answer was a guess.
    const check = "cd local-agent-x; for b in agent/w1 agent/w2; do echo \"$b: $(git rev-list --count main..$b 2>/dev/null)\"; git log --format='%h %cr %s' main..$b | head -5; done";
    for (const provider of PROVIDER_IDS) {
      const op = turn("Eta?", { contextPack: { routing: { preferredProvider: provider } } });
      expect([provider, call(op, "bash", { command: check }).outcome.kind]).toEqual([provider, "continue"]);
      expect([provider, call(op, "bash", { command: "git log -1 && npm test" }).outcome.kind]).toEqual([provider, "halt"]);
      // A started process keeps running after the turn, whatever its command.
      expect([provider, call(op, "process_start", { command: "tail -f run.log" }).outcome.kind]).toEqual([provider, "halt"]);
    }
  });

  it("lets an HTTP request that only fetches run, on every provider: the 'Is the sidecar running?' turn", () => {
    // op_voice_turn_93862de681684e08 (2026-12-17): its health GET was refused and
    // the agent told the owner to ask again.
    for (const provider of PROVIDER_IDS) {
      const op = turn("Is the sidecar running?", { contextPack: { routing: { preferredProvider: provider } } });
      for (const args of [
        { url: "http://127.0.0.1:8765/health" },
        { url: "https://discord.com/api/v10/users/@me", method: "GET" },
        { url: "http://127.0.0.1:8765/health", method: "head" },
      ]) {
        expect([provider, args, call(op, "http_request", args).outcome.kind]).toEqual([provider, args, "continue"]);
      }
      expect([provider, call(op, "ari_http", { action: "get", url: "https://example.com" }).outcome.kind]).toEqual([provider, "continue"]);
      for (const args of [
        { url: "https://example.com/api", method: "POST", body: "{}" },
        { url: "https://example.com/api", method: "DELETE" },
        { url: "https://example.com/report.pdf", save_to: "report.pdf" },
      ]) {
        expect([provider, args, call(op, "http_request", args).outcome.kind]).toEqual([provider, args, "halt"]);
      }
      expect([provider, call(op, "ari_http", { action: "post", url: "https://example.com" }).outcome.kind]).toEqual([provider, "halt"]);
    }
  });

  it("leaves a turn that asks for something done alone", () => {
    const op = turn("can you re-run the codex rows of the eval?");
    expect(call(op, "bash", { command: "npx tsx eval/scoreboard/run.mjs" }).outcome.kind).toBe("continue");
  });

  it("a mid-turn request lifts it; a mid-turn question does not", () => {
    const op = turn("is the eval still running?");
    midTurn(op, "how long is left?");
    expect(isQuestionOnlyTurn(op)).toBe(true);
    midTurn(op, "ok, re-run the codex rows");
    expect(isQuestionOnlyTurn(op)).toBe(false);
    expect(call(op, "bash", { command: "npx tsx eval/scoreboard/run.mjs" }).outcome.kind).toBe("continue");
  });

  it("a mid-turn message the lists cannot read lifts the refusal", () => {
    const op = turn("is the eval still running?");
    midTurn(op, "ок, можешь перезапустить?");
    expect(isQuestionOnlyTurn(op)).toBe(false);
    const { outcome, ctx } = call(op, "bash", { command: "npx tsx eval/scoreboard/run.mjs" });
    expect(outcome.kind).toBe("continue");
    expect(ctx.coordinationNote).toContain("question mark");
  });

  it("a tool search never carries the note: its result is parsed for the tools it loaded", () => {
    expect(allowedWhileAnswering("tool_search", { query: "email" })).toBe(true);
    const { ctx } = call(turn("Можешь отправить письмо?"), "tool_search", { query: "email" });
    expect(ctx.coordinationNote).toBeUndefined();
  });

  it("a question asked mid-turn into a turn doing work never draws the line", () => {
    const op = turn("fix the codex rows of the eval");
    midTurn(op, "is it still running?");
    expect(isQuestionOnlyTurn(op)).toBe(false);
  });

  it("only a turn a person opened: background work and harness-written tasks are not asked", () => {
    expect(isQuestionOnlyTurn(turn("is it done?", { type: "agent_spawn", lane: "background" }))).toBe(false);
    expect(isQuestionOnlyTurn(turn("is it done?", { taskProvenance: "harness" }))).toBe(false);
    expect(isQuestionOnlyTurn(turn("is it done?", { taskProvenance: "agent" }))).toBe(false);
    expect(isQuestionOnlyTurn(turn("is it done?", { type: "voice_turn" }))).toBe(true);
    expect(isQuestionOnlyTurn(undefined)).toBe(false);
    expect(isQuestionOnlyTurn("op-missing")).toBe(false);
    // An op read back with no task text (an older record): no question, and no throw in the resolve phase.
    const bare = turn("");
    delete ops.get(bare)!.task;
    expect(isQuestionOnlyTurn(bare)).toBe(false);
    expect(call(bare, "bash", { command: "ls" }).outcome.kind).toBe("continue");
  });

  it("allowedWhileAnswering is plan mode's line plus the turn's own controls", () => {
    expect(allowedWhileAnswering("read", { path: "x" })).toBe(true);
    expect(allowedWhileAnswering("wrap_up", {})).toBe(true);
    expect(allowedWhileAnswering("write", { path: "x", content: "y" })).toBe(false);
    expect(allowedWhileAnswering("email_send", { to: "a@b.c" })).toBe(false);
    expect(allowedWhileAnswering("http_request", { url: "http://127.0.0.1/health" })).toBe(true);
    expect(allowedWhileAnswering("http_request", { url: "http://127.0.0.1/x", method: "PUT" })).toBe(false);
  });

  it("a question about the screen may look at it, and still may not act on it", () => {
    // "You see that folder that's open called PJ Docs?" had its window list refused (2026-12-18).
    for (const action of ["windows", "controls", "zoom", "screen_size", "position"]) expect(allowedWhileAnswering("computer", { action }), action).toBe(true);
    for (const action of ["click", "type", "press", "switch_to", "open_app", "scroll"]) expect(allowedWhileAnswering("computer", { action }), action).toBe(false);
  });
});

describe("a call that is part of the answer", () => {
  it("runs on a question: a look at the screen, a card, a file's rendering, a skill read", () => {
    for (const [name, args] of [["screen_capture", {}], ["camera_capture", {}], ["show_card", { title: "x" }], ["preview_document", { file_path: "a.docx" }],
      ["android", { action: "screenshot" }], ["ios", { action: "screenshot" }], ["protocol", { action: "get", params: { name: "x" } }]] as const) {
      expect(allowedWhileAnswering(name, args), name).toBe(true);
    }
  });

  it("does not become a read elsewhere: a personal agent still asks before it looks at the screen", () => {
    expect(isReadOnlyCall("screen_capture", {})).toBe(false);
    expect(isReadOnlyCall("android", { action: "screenshot" })).toBe(false);
  });
});

/** The gate's reading before unread messages were told apart, frozen here: what it let through must stay let through. */
function readAsQuestionBefore(message: string): boolean {
  const text = message.trim();
  if (!/\?[\s)"'*_]*$/.test(text)) return false;
  if (/\b(?:can|could|would|will|won't|cant|can't|couldn't|wouldn't)\s+(?:you|u|we)\b|\b(?:let'?s|lets)\b|\bplease\b|\bpls\b|\bplz\b|\bfor\s+me\b|\bdo\s+it\b/i.test(text)) return false;
  const verbs = new Set(["fix", "send", "build", "push", "delete", "restart", "run"]);
  const filler = new Set(["ok", "so", "and", "now", "yes"]);
  return !text.split(/(?<=[.!?;:\n])\s+|\n+/).filter(Boolean).some((s) =>
    verbs.has(s.toLowerCase().replace(/[^a-z'\s-]/g, " ").split(/\s+/).filter(Boolean).find((w) => !filler.has(w)) ?? ""));
}

describe("generated mixed messages", () => {
  // Every word the pieces hold that the frozen copy's shortened lists need is in them.
  const PIECES = {
    other: ["Анна,", "да,", "ок", "можешь", "отправить", "письмо", "东京", "你能发吗", "カード", "البريد", "ईमेल", "Ошибка: файл не найден\n", "«Привет»", "エラーが発生しました\n\n"],
    latin: [
      "fix", "send", "build", "push", "restart", "the", "is", "whats", "it", "status", "ok", "so", "please", "can you", "let's", "do it", "for me", "eta.",
      "Fix", "Send", "Is", "Who's", "What's", "Status", "OK", "Meaning", "IS", "WHATS THE STATUS", "FIX", "PLEASE",
      "r u", "u", "A", "follow-up", "re-run", "e-mail", "and/or", "w/", "résumé", "café", "Ana", "IT", "iPhone", "don’t",
      "Анна's", "Анна’s", "你能把README更新吗", "请push代码", "东京office", "μs", "10kΩ", "v2", "build...",
    ],
    spanish: ["¿puedes", "(¿puedes", "¿¿puedes", "¿Qué"],
    neither: ["я", "hello.py", "node_modules", "ana@example.com", "v2.1", "b2b", "https://example.com/a?id=ab", "5", "Ω", "ಠ_ಠ", "ツ", "✅", "—", "¿"],
  };
  type Kind = keyof typeof PIECES;
  const KINDS = Object.keys(PIECES) as Kind[];
  let seed = 7;
  const pick = <T>(from: readonly T[]): T => {
    seed = (Math.imul(seed, 1103515245) + 12345) >>> 0;
    return from[(seed >>> 16) % from.length];
  };

  it("refuses exactly what it refused before, less the messages with nothing for the lists to read", () => {
    const seen = { refused: 0, noted: 0, letThrough: 0 };
    for (let i = 0; i < 20_000; i++) {
      const parts = Array.from({ length: pick([1, 2, 3, 4, 5]) }, () => {
        const kind = pick(KINDS);
        return { kind, text: pick(PIECES[kind]) };
      });
      const message = parts.map((p) => p.text + pick([" ", " ", " ", ". ", "\n"])).join("").trimEnd() + pick(["?", "?", "?", "??", "?)", " ?", "", "."]);
      const has = (kind: Kind) => parts.some((p) => p.kind === kind);
      const unread = has("spanish") || (has("other") && !has("latin"));
      const before = readAsQuestionBefore(message);

      const { outcome, ctx } = call(turn(message), "write", { path: "x", content: "y" });
      const now = outcome.kind === "halt" ? "refused" : ctx.coordinationNote ? "noted" : "letThrough";
      expect([message, now]).toEqual([message, !before ? "letThrough" : unread ? "noted" : "refused"]);
      seen[now]++;
    }
    for (const count of Object.values(seen)) expect(count).toBeGreaterThan(500);
  });
});
