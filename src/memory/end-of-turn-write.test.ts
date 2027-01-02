/**
 * Pins the discriminated-union contract of `applyWrite` (and the matching
 * caller branches in `runEndOfTurnMemoryWrite`).
 *
 * applyWrite was changed from returning void to returning ApplyWriteResult:
 *   - { ok: true }
 *   - { ok: false; blocked: true;  reason: string }   ← gate refusal
 *   - { ok: false; blocked?: false; reason: string }  ← skip / generic
 *
 * The caller switches on `blocked` to emit distinct WARN log lines. If a
 * future refactor silently reverts to void, or collapses the two failure
 * branches, these tests fail loudly.
 *
 * writeMemorySafely is MOCKED here. The real write gate + promotion gate are
 * exercised UNMOCKED in end-of-turn-write.gate.test.ts — keep it that way, or
 * a write that the gate blocks in production stays green in tests.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

// Mock writeMemorySafely + appendProfileOverflow BEFORE importing
// end-of-turn-write so the bindings are in place when the module resolves its
// imports. The real MemoryWriteBlocked class is re-exported so tests can
// throw the exact same shape production catches. appendProfileOverflow is the
// daily-log overflow fallback (write-safely.ts) — mocked here for the same
// reason as writeMemorySafely: this file pins the discriminated-union
// CONTRACT, not the real write gate (that's end-of-turn-write.gate.test.ts).
const writeMemorySafelyMock = vi.fn();
const appendProfileOverflowMock = vi.fn();
vi.mock("./write-safely.js", async () => {
  const actual =
    await vi.importActual<typeof import("./write-safely.js")>("./write-safely.js");
  return {
    ...actual,
    writeMemorySafely: writeMemorySafelyMock,
    appendProfileOverflow: appendProfileOverflowMock,
  };
});

// Mock the classifier transport so runEndOfTurnMemoryWrite tests can script
// the decision without an LLM call. __nextDecision is scripted per-test and
// played back as the raw JSON reply on the wire — the real classifySchema
// (schema validation + retry) runs on top of it. classifyJson (used by
// compactProfileIfOverCap's semantic-compaction step) defaults to null —
// "unavailable", so the char-limit tests exercise the fail-open path.
let __nextDecision: unknown = null;
const classifyMock = vi.fn(async () =>
  __nextDecision == null ? null : JSON.stringify(__nextDecision),
);
vi.mock("../classifiers/classify-with-llm.js", () => ({
  classifyWithLLM: classifyMock,
  classifyJson: vi.fn(async () => null),
}));

// Mock provider availability — runEndOfTurnMemoryWrite gates on it BEFORE
// consuming the curate signal. null = no credentialed provider.
let __providerCtx: { provider: string; apiKey: string; model: string } | null = {
  provider: "anthropic", apiKey: "k", model: "",
};
vi.mock("../providers/resolve-provider-context.js", () => ({
  resolveProviderContext: vi.fn(async () => __providerCtx),
}));

const { applyWrite, runEndOfTurnMemoryWrite } = await import("./end-of-turn-write.js");
const { boostNudgePriority, hasCurateSignal } = await import("./curate-nudge.js");
const { MemoryWriteBlocked, MAX_PROFILE_CHARS } = await import("./write-safely.js");
const { PERSONALITY_FILES } = await import("./personality.js");
const { resolveProviderContext } = await import("../providers/resolve-provider-context.js");
const { sessionModelPins } = await import("../session/model-pin.js");
const { markSessionPrivate, pinnedChatInScope, PrivateSessionRefusal, privateSessionInScope, refuseCloudModelSend, runForSession } =
  await import("../session/private-session.js");

interface FakeMemory {
  getMemoryDir(): string;
}

let tempDir: string;
let memory: FakeMemory;

/** EndOfTurnContext over the fake memory — applyWrite takes the whole turn
 *  context (session for the promotion claims, turn rows for the marker scan). */
function ctxFor(
  sessionId: string,
  userMessage = "always sort my reports by date",
  assistantReply = "got it",
) {
  return {
    sessionId,
    userMessage,
    assistantReply,
    turnMessages: [{ role: "user", content: userMessage }, { role: "assistant", content: assistantReply }] as unknown[],
    memory: memory as unknown as Parameters<typeof runEndOfTurnMemoryWrite>[0]["memory"],
  };
}

beforeEach(() => {
  tempDir = mkdtempSync(join(tmpdir(), "lax-eot-"));
  mkdirSync(join(tempDir, "memory"), { recursive: true });
  memory = { getMemoryDir: () => join(tempDir, "memory") };
  writeMemorySafelyMock.mockReset();
  appendProfileOverflowMock.mockReset();
  classifyMock.mockClear();
  __nextDecision = null;
  __providerCtx = { provider: "anthropic", apiKey: "k", model: "" };
});

afterEach(() => {
  try { rmSync(tempDir, { recursive: true, force: true }); } catch {}
});

function appendDecision(content = "User prefers terse answers."): {
  write: true;
  action: "append";
  section_heading: null;
  content: string;
} {
  return { write: true, action: "append", section_heading: null, content };
}

describe("applyWrite — discriminated-union return contract", () => {
  it("returns { ok: true } when writeMemorySafely resolves", async () => {
    writeMemorySafelyMock.mockReturnValueOnce(undefined);

    const result = await applyWrite(appendDecision(), ctxFor("sess-apply"));

    expect(result).toEqual({ ok: true });
    if (result.ok) {
      // narrow check — `ok: true` variant has no `reason` / `blocked` fields
      expect((result as Record<string, unknown>).reason).toBeUndefined();
      expect((result as Record<string, unknown>).blocked).toBeUndefined();
    }
    expect(writeMemorySafelyMock).toHaveBeenCalledTimes(1);
  });

  it("returns { ok: false, blocked: true, reason } when MemoryWriteBlocked is thrown", async () => {
    const blockedReason = "external untrusted marker";
    writeMemorySafelyMock.mockImplementationOnce(() => {
      throw new MemoryWriteBlocked({
        reason: blockedReason,
        injectionScore: 0.95,
        source: "eot",
        target: join(tempDir, "memory", PERSONALITY_FILES.user),
      });
    });

    const result = await applyWrite(appendDecision(), ctxFor("sess-apply"));

    // Pin the discriminated property — this is the contract the caller's
    // switch depends on. A regression that drops `blocked: true` would make
    // the caller log the wrong WARN line.
    expect(result.ok).toBe(false);
    expect(result).toMatchObject({ ok: false, blocked: true, reason: blockedReason });
    if (!result.ok) {
      expect(result.blocked).toBe(true);
    }
  });

  it("rethrows generic errors (caller's try/catch handles them) — NOT { blocked: true }", async () => {
    // Production semantics: only MemoryWriteBlocked is caught and reshaped
    // into the discriminated union. Anything else propagates so the caller
    // can log a generic "write failed" line.
    writeMemorySafelyMock.mockImplementationOnce(() => {
      throw new Error("disk full");
    });

    await expect(applyWrite(appendDecision(), ctxFor("sess-apply"))).rejects.toThrow(/disk full/);
  });

  it("returns { ok: false, reason: /limit/i } and does NOT set blocked when char limit is exceeded — routes to the daily log instead of dropping the fact", async () => {
    // Seed USER.md with content just under the cap so the next append
    // pushes it over the USER.md char cap. classifyJson defaults to null
    // (mocked "unavailable" above), so compaction fails open and this still
    // exceeds the cap after the attempt.
    const userPath = join(tempDir, "memory", PERSONALITY_FILES.user);
    writeFileSync(userPath, "x".repeat(MAX_PROFILE_CHARS - 50), "utf-8");

    const result = await applyWrite(
      appendDecision("y".repeat(200)), // (cap - 50) + ~200 > cap
      ctxFor("sess-apply"),
    );

    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.reason).toMatch(new RegExp(String(MAX_PROFILE_CHARS)));
      // blocked must be absent (or false) on the char-limit branch so the
      // caller's switch routes to the generic "skipped" WARN, not the
      // taint-gate WARN.
      expect(result.blocked).toBeFalsy();
    }
    // Never silently dropped: the new content was handed to the daily-log
    // overflow fallback instead of writing (or discarding) the profile.
    expect(appendProfileOverflowMock).toHaveBeenCalledTimes(1);
    expect(appendProfileOverflowMock.mock.calls[0][0]).toMatchObject({
      target: userPath,
      content: "y".repeat(200),
      source: "eot",
    });
    expect(writeMemorySafelyMock).not.toHaveBeenCalled();
  });
});

describe("runEndOfTurnMemoryWrite — caller emits distinct WARN lines per variant", () => {
  let warnSpy: ReturnType<typeof vi.spyOn>;
  let infoSpy: ReturnType<typeof vi.spyOn>;

  beforeEach(() => {
    // src/logger.ts routes warn + error through console.error (stderr split),
    // and info + debug through console.log. Spy at the console layer so we
    // don't have to crack the logger module open.
    warnSpy = vi.spyOn(console, "error").mockImplementation(() => {});
    infoSpy = vi.spyOn(console, "log").mockImplementation(() => {});
  });

  afterEach(() => {
    warnSpy.mockRestore();
    infoSpy.mockRestore();
  });

  function findWarn(needle: RegExp): string | undefined {
    for (const call of warnSpy.mock.calls) {
      const joined = call.map(String).join(" ");
      if (needle.test(joined)) return joined;
    }
    return undefined;
  }

  it("logs a WARN containing 'BLOCKED' when applyWrite returns blocked:true", async () => {
    __nextDecision = appendDecision();
    writeMemorySafelyMock.mockImplementationOnce(() => {
      throw new MemoryWriteBlocked({
        reason: "external marker present",
        injectionScore: 0.95,
        source: "eot",
        target: join(tempDir, "memory", PERSONALITY_FILES.user),
      });
    });

    await runEndOfTurnMemoryWrite(ctxFor("sess-block", "hello", "hi"));

    const blockedLine = findWarn(/blocked/i);
    expect(blockedLine).toBeDefined();
    expect(blockedLine).toMatch(/external marker present/);
  });

  it("a marker in a TOOL-RESULT row (final text clean) is declined BEFORE the classifier — no LLM call, WARN, 'completed'", async () => {
    __nextDecision = appendDecision();
    const ctx = ctxFor("sess-early-block", "hello", "hi");
    // read_file's flag on an injection-pattern file lands in a tool row, not
    // in the user/assistant text the classifier prompt is built from.
    ctx.turnMessages.splice(1, 0, { role: "tool", tool_call_id: "c1", content: "INJECTION WARNING: file matched injection patterns" });

    const outcome = await runEndOfTurnMemoryWrite(ctx);

    expect(outcome).toBe("completed");
    expect(classifyMock).not.toHaveBeenCalled();
    expect(writeMemorySafelyMock).not.toHaveBeenCalled();
    expect(findWarn(/external-untrusted marker/)).toMatch(/BLOCKED by taint gate/);
  });

  it("persist fallback (turnMessages=null — tool rows unrecoverable) is declined BEFORE the classifier, logged once", async () => {
    __nextDecision = appendDecision();

    const outcome = await runEndOfTurnMemoryWrite({ ...ctxFor("sess-null-rows", "hello", "hi"), turnMessages: null });

    expect(outcome).toBe("completed");
    expect(classifyMock).not.toHaveBeenCalled();
    expect(writeMemorySafelyMock).not.toHaveBeenCalled();
    const declines = warnSpy.mock.calls.filter((call: unknown[]) => /rows unavailable/.test(call.map(String).join(" ")));
    expect(declines).toHaveLength(1);
  });

  it("logs a WARN that does NOT say 'blocked' when applyWrite returns ok:false without the flag", async () => {
    // Char-limit branch returns { ok: false, reason } with no blocked:true.
    const userPath = join(tempDir, "memory", PERSONALITY_FILES.user);
    writeFileSync(userPath, "x".repeat(MAX_PROFILE_CHARS - 50), "utf-8");

    __nextDecision = appendDecision("y".repeat(200));

    await runEndOfTurnMemoryWrite(ctxFor("sess-skip", "hello", "hi"));

    const skipLine = findWarn(/skipped/i);
    expect(skipLine).toBeDefined();
    // The two WARN variants must be distinguishable — the skipped line
    // does NOT carry the "BLOCKED" phrase the gated line uses.
    expect(skipLine).not.toMatch(/BLOCKED/);
    expect(skipLine).toMatch(new RegExp(String(MAX_PROFILE_CHARS))); // reason carried through
  });
});

describe("runEndOfTurnMemoryWrite — availability gating (unavailable ≠ success)", () => {
  it("no credentialed provider → 'unavailable': signal NOT consumed, classifier NOT called; a later run with a provider extracts with the survived signal", async () => {
    const sess = "sess-avail-1";
    boostNudgePriority(sess, "explicit-remember");
    expect(hasCurateSignal(sess)).toBe(true);

    // Phase 1 — settings point at a dead provider (the soak config class).
    __providerCtx = null;
    const outcome = await runEndOfTurnMemoryWrite(ctxFor(sess));
    expect(outcome).toBe("unavailable");
    expect(classifyMock).not.toHaveBeenCalled();
    // The trigger signal survives — it was NOT consumed by an impossible run.
    expect(hasCurateSignal(sess)).toBe(true);

    // Phase 2 — provider comes back: the survived signal drives a real pass.
    __providerCtx = { provider: "anthropic", apiKey: "k", model: "" };
    __nextDecision = appendDecision();
    writeMemorySafelyMock.mockReturnValueOnce(undefined);
    const outcome2 = await runEndOfTurnMemoryWrite(ctxFor(sess));
    expect(outcome2).toBe("completed");
    expect(classifyMock).toHaveBeenCalledTimes(1);
    expect(writeMemorySafelyMock).toHaveBeenCalledTimes(1);
    // Signal consumed by the run that actually happened.
    expect(hasCurateSignal(sess)).toBe(false);
  });

  it("env kill switch → 'unavailable' and the signal is preserved", async () => {
    const sess = "sess-avail-2";
    boostNudgePriority(sess, "preference-stated");
    process.env.LAX_MEMORY_END_OF_TURN = "0";
    try {
      const outcome = await runEndOfTurnMemoryWrite(ctxFor(sess));
      expect(outcome).toBe("unavailable");
      expect(classifyMock).not.toHaveBeenCalled();
      expect(hasCurateSignal(sess)).toBe(true);
    } finally {
      delete process.env.LAX_MEMORY_END_OF_TURN;
    }
  });

  it("credentialed path pinned: a decision (even write=false) completes and consumes the signal", async () => {
    const sess = "sess-avail-3";
    boostNudgePriority(sess, "correction-detected");
    __nextDecision = { write: false };
    const outcome = await runEndOfTurnMemoryWrite(ctxFor(sess));
    expect(outcome).toBe("completed");
    expect(hasCurateSignal(sess)).toBe(false);
    expect(writeMemorySafelyMock).not.toHaveBeenCalled();
  });

  it("null decision after a reachable classifier is 'completed' (transient failure, not unavailability)", async () => {
    const sess = "sess-avail-4";
    boostNudgePriority(sess, "explicit-remember");
    __nextDecision = null; // timeout / parse failure
    const outcome = await runEndOfTurnMemoryWrite(ctxFor(sess));
    expect(outcome).toBe("completed");
    expect(classifyMock).toHaveBeenCalledTimes(1);
    expect(hasCurateSignal(sess)).toBe(false); // consumed — pre-existing semantics
  });
});

describe("runEndOfTurnMemoryWrite — schema-validated decision (classifySchema wire)", () => {
  it("a valid write decision on the wire lands the write", async () => {
    __nextDecision = appendDecision();
    writeMemorySafelyMock.mockReturnValueOnce(undefined);
    const outcome = await runEndOfTurnMemoryWrite(ctxFor("sess-schema-ok"));
    expect(outcome).toBe("completed");
    expect(classifyMock).toHaveBeenCalledTimes(1);
    expect(writeMemorySafelyMock).toHaveBeenCalledTimes(1);
  });

  it("valid JSON with an oversized content is rejected by the schema — one retry, then no write", async () => {
    __nextDecision = appendDecision("x".repeat(801)); // schema cap is 800
    const outcome = await runEndOfTurnMemoryWrite(ctxFor("sess-schema-cap"));
    expect(outcome).toBe("completed"); // transient failure, not unavailability
    expect(classifyMock).toHaveBeenCalledTimes(2); // the single self-correction retry
    expect(writeMemorySafelyMock).not.toHaveBeenCalled();
  });

  it("the retired legacy file:\"mind\" is rejected → no write", async () => {
    __nextDecision = { ...appendDecision(), file: "mind" };
    await runEndOfTurnMemoryWrite(ctxFor("sess-schema-mind"));
    expect(writeMemorySafelyMock).not.toHaveBeenCalled();
  });

  it("file:\"user\" (legacy but accepted) still writes", async () => {
    __nextDecision = { ...appendDecision(), file: "user" };
    writeMemorySafelyMock.mockReturnValueOnce(undefined);
    await runEndOfTurnMemoryWrite(ctxFor("sess-schema-user"));
    expect(writeMemorySafelyMock).toHaveBeenCalledTimes(1);
  });

  it("replace_section without a section_heading is rejected → no write", async () => {
    __nextDecision = { write: true, action: "replace_section", section_heading: "   ", content: "c" };
    await runEndOfTurnMemoryWrite(ctxFor("sess-schema-heading"));
    expect(writeMemorySafelyMock).not.toHaveBeenCalled();
  });

  it("non-JSON garbage on the wire → retried once → null decision → no write, 'completed'", async () => {
    classifyMock
      .mockResolvedValueOnce("I don't think we should write anything.")
      .mockResolvedValueOnce("Still prose, sorry.");
    const outcome = await runEndOfTurnMemoryWrite(ctxFor("sess-schema-garbage"));
    expect(outcome).toBe("completed");
    expect(classifyMock).toHaveBeenCalledTimes(2);
    expect(writeMemorySafelyMock).not.toHaveBeenCalled();
  });

  it("garbage first reply, valid decision on the self-correction retry → the write lands", async () => {
    classifyMock
      .mockResolvedValueOnce("hmm let me think")
      .mockResolvedValueOnce(JSON.stringify(appendDecision()));
    writeMemorySafelyMock.mockReturnValueOnce(undefined);
    const outcome = await runEndOfTurnMemoryWrite(ctxFor("sess-schema-retry"));
    expect(outcome).toBe("completed");
    expect(classifyMock).toHaveBeenCalledTimes(2);
    expect(writeMemorySafelyMock).toHaveBeenCalledTimes(1);
  });
});

it("runs on the model the chat is pinned to, not the one selected in the app", async () => {
  const before = process.env.LAX_DATA_DIR;
  process.env.LAX_DATA_DIR = tempDir;
  sessionModelPins().set("chat-pinned-eot", { provider: "codex", model: "gpt-6" });
  let chat: string | null = null;
  vi.mocked(resolveProviderContext).mockImplementationOnce(async () => { chat = pinnedChatInScope(); return null; });
  await runEndOfTurnMemoryWrite(ctxFor("chat-pinned-eot"));
  if (before === undefined) delete process.env.LAX_DATA_DIR; else process.env.LAX_DATA_DIR = before;
  expect(chat).toBe("chat-pinned-eot");
});

// The pass runs after the turn, outside the turn's own private scope, and a
// cloud send is refused only inside one. The scope is the real one; the model
// call and the provider lookup are stood in and record the scope they see.
describe("runEndOfTurnMemoryWrite — a private chat's pass runs as that chat's work", () => {
  const PRIVATE = "chat-private-eot";
  const PLAIN = "chat-plain-eot";
  const dataDirBefore = process.env.LAX_DATA_DIR;
  let logSpy: ReturnType<typeof vi.spyOn>;
  let scopeAtLookup: Array<string | null>;
  let scopeAtModelCall: Array<string | null>;

  beforeEach(() => {
    process.env.LAX_DATA_DIR = tempDir; // the private marks live here
    logSpy = vi.spyOn(console, "error").mockImplementation(() => {});
    scopeAtLookup = [];
    scopeAtModelCall = [];
    __nextDecision = appendDecision();
    vi.mocked(resolveProviderContext).mockImplementationOnce(async () => {
      scopeAtLookup.push(privateSessionInScope());
      return __providerCtx;
    });
    markSessionPrivate(PRIVATE);
  });

  afterEach(() => {
    logSpy.mockRestore();
    if (dataDirBefore === undefined) delete process.env.LAX_DATA_DIR;
    else process.env.LAX_DATA_DIR = dataDirBefore;
  });

  /** The next model call records its scope, then replies with the decision. */
  function recordModelCall(): void {
    classifyMock.mockImplementationOnce(async () => {
      scopeAtModelCall.push(privateSessionInScope());
      return JSON.stringify(__nextDecision);
    });
  }

  /** The next model call is a cloud send, checked as every real one is. */
  function sendToCloud(): { refusal: unknown } {
    const seen: { refusal: unknown } = { refusal: null };
    classifyMock.mockImplementationOnce(async () => {
      try {
        refuseCloudModelSend("Memory", { provider: "anthropic" });
      } catch (e) {
        seen.refusal = e;
        throw e;
      }
      return JSON.stringify(__nextDecision);
    });
    return seen;
  }

  it("called from outside any scope: the provider lookup and the model call both see this chat in scope", async () => {
    recordModelCall();
    expect(privateSessionInScope()).toBeNull();

    const outcome = await runEndOfTurnMemoryWrite(ctxFor(PRIVATE));

    expect(scopeAtModelCall).toEqual([PRIVATE]);
    expect(scopeAtLookup).toEqual([PRIVATE]);
    expect(classifyMock).toHaveBeenCalledTimes(1);
    expect(writeMemorySafelyMock).toHaveBeenCalledTimes(1);
    expect(outcome).toBe("completed");
    expect(privateSessionInScope()).toBeNull();
  });

  it("a chat not marked private gets no private scope, and the same outcome", async () => {
    recordModelCall();

    const outcome = await runEndOfTurnMemoryWrite(ctxFor(PLAIN));

    expect(scopeAtLookup).toEqual([null]);
    expect(scopeAtModelCall).toEqual([null]);
    expect(classifyMock).toHaveBeenCalledTimes(1);
    expect(writeMemorySafelyMock).toHaveBeenCalledTimes(1);
    expect(outcome).toBe("completed");
  });

  it("called from inside the chat's own scope: one pass, still in scope", async () => {
    recordModelCall();

    const outcome = await runForSession(PRIVATE, () => runEndOfTurnMemoryWrite(ctxFor(PRIVATE)));

    expect(scopeAtModelCall).toEqual([PRIVATE]);
    expect(classifyMock).toHaveBeenCalledTimes(1);
    expect(writeMemorySafelyMock).toHaveBeenCalledTimes(1);
    expect(outcome).toBe("completed");
  });

  it("no local model to run on: 'unavailable' reaches the caller through the scope, and the signal is kept", async () => {
    boostNudgePriority(PRIVATE, "explicit-remember");
    __providerCtx = null;

    const outcome = await runEndOfTurnMemoryWrite(ctxFor(PRIVATE));

    expect(outcome).toBe("unavailable");
    expect(scopeAtLookup).toEqual([PRIVATE]);
    expect(classifyMock).not.toHaveBeenCalled();
    expect(hasCurateSignal(PRIVATE)).toBe(true);
  });

  it("a cloud send in a private chat's pass is refused: logged, nothing written, 'completed'", async () => {
    const seen = sendToCloud();

    const outcome = await runEndOfTurnMemoryWrite(ctxFor(PRIVATE));

    expect(seen.refusal).toBeInstanceOf(PrivateSessionRefusal);
    expect(classifyMock).toHaveBeenCalledTimes(1);
    expect(writeMemorySafelyMock).not.toHaveBeenCalled();
    expect(outcome).toBe("completed");
    const logged = logSpy.mock.calls.map((call: unknown[]) => call.map(String).join(" "));
    expect(logged.some((line: string) => line.includes("This chat is private"))).toBe(true);
  });

  it("the same cloud send in a chat not marked private goes through and the write lands", async () => {
    const seen = sendToCloud();

    const outcome = await runEndOfTurnMemoryWrite(ctxFor(PLAIN));

    expect(seen.refusal).toBeNull();
    expect(writeMemorySafelyMock).toHaveBeenCalledTimes(1);
    expect(outcome).toBe("completed");
  });
});
