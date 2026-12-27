import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import { buildTurnContextCached, clearTurnContextCache } from "./turn-context-cache.js";
import type { MemoryManager, TurnContext, TurnContextInput } from "../memory/index.js";

// Locks CM-1: the cache used to anchor its invalidation hash on the FIRST user
// message of the window, so for any short session it never changed and served
// the full TTL. The fix fingerprints the CURRENT query (SimHash + Hamming) and
// bounds the TTL so a pivot rebuilds and the clock stays fresh.

function ctx(tag: string): TurnContext {
  return {
    contextBlock: `<core_memory>${tag}</core_memory>`,
    contextBlockVolatile: `<current_datetime>${tag}</current_datetime>`,
    recall: { entries: [{ ref: "m1", text: tag }], pastSessions: false },
    smartContext: "",
    memoryContext: tag,
    notifications: [],
    knownProjectsFound: false,
  };
}

function fakeManager(): { mgr: MemoryManager; build: ReturnType<typeof vi.fn> } {
  let n = 0;
  const build = vi.fn(async (_input: TurnContextInput) => ctx(`build-${++n}`));
  const mgr = { buildTurnContext: build } as unknown as MemoryManager;
  return { mgr, build };
}

function input(userMessage: string, priorUserMsgs: string[] = []): TurnContextInput {
  return {
    userMessage,
    sessionId: "sess-1",
    sessionMessages: priorUserMsgs.map(c => ({ role: "user", content: c })),
  };
}

describe("buildTurnContextCached invalidation (CM-1)", () => {
  beforeEach(() => clearTurnContextCache());
  afterEach(() => {
    clearTurnContextCache();
    vi.useRealTimers();
  });

  it("rebuilds when the current turn pivots to a different project (no stale replay)", async () => {
    const { mgr, build } = fakeManager();

    const first = "Let's work on the billing service invoice PDF export layout";
    const pivot = "Now switch to the mobile app push notification permission prompt flow";

    const r1 = await buildTurnContextCached(mgr, input(first));
    expect(build).toHaveBeenCalledTimes(1);
    expect(r1.memoryContext).toBe("build-1");

    const r2 = await buildTurnContextCached(mgr, input(pivot, [first]));
    expect(build).toHaveBeenCalledTimes(2);
    expect(r2.memoryContext).toBe("build-2");
    expect(r2.contextBlock).not.toBe(r1.contextBlock);
  });

  it("reuses the cached context for a near-identical same-topic follow-up", async () => {
    const { mgr, build } = fakeManager();

    const q = "How does the billing service invoice PDF export layout work here";
    const r1 = await buildTurnContextCached(mgr, input(q));
    expect(build).toHaveBeenCalledTimes(1);

    const r2 = await buildTurnContextCached(mgr, input(q, [q]));
    expect(build).toHaveBeenCalledTimes(1);
    expect(r2.memoryContext).toBe(r1.memoryContext);
  });

  it("does not serve an entry older than the TTL (bounds the frozen clock)", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-07-02T10:00:00Z"));
    const { mgr, build } = fakeManager();

    const q = "Explain the billing service invoice PDF export layout in detail";
    await buildTurnContextCached(mgr, input(q));
    expect(build).toHaveBeenCalledTimes(1);

    vi.advanceTimersByTime(6 * 60 * 1000);
    await buildTurnContextCached(mgr, input(q, [q]));
    expect(build).toHaveBeenCalledTimes(2);
  });
});

// Locks the 2026-07-14 hang: a wedged retrieval dependency (Ollama embed,
// reranker load) made buildTurnContext block chat prepare for 95-200s. The
// wallclock backstop ships the turn with only the profile files instead of
// freezing, and the late build still warms the cache for the next turn.
// The profile files must survive the backstop: on 2026-10-06 an empty block
// made a named agent tell its user it had no name.
describe("buildTurnContextCached wallclock backstop", () => {
  beforeEach(() => clearTurnContextCache());
  afterEach(() => {
    clearTurnContextCache();
    vi.useRealTimers();
  });

  it("ships only the profile block when the build exceeds the wallclock, then serves the late build from cache", async () => {
    vi.useFakeTimers();
    let resolveBuild: (c: TurnContext) => void;
    const slow = new Promise<TurnContext>((r) => { resolveBuild = r; });
    const build = vi.fn(async (_input: TurnContextInput) => slow);
    const profile = "<agent_identity>\n- Name: Primal\n</agent_identity>";
    const mgr = { buildTurnContext: build, buildProfileBlock: async () => profile } as unknown as MemoryManager;

    const q = "Change the background pattern on the sip dirty landing page hero";
    const pending = buildTurnContextCached(mgr, input(q));
    await vi.advanceTimersByTimeAsync(10_100);
    const degraded = await pending;
    expect(degraded.contextBlock).toBe(profile);
    expect(degraded.recall).toBeNull();
    expect(degraded.notifications).toEqual([]);

    // The wedged build completes late — it must warm the cache, not vanish.
    resolveBuild!(ctx("late"));
    await vi.advanceTimersByTimeAsync(0);

    const next = await buildTurnContextCached(mgr, input(q, [q]));
    expect(next.memoryContext).toBe("late");
    expect(build).toHaveBeenCalledTimes(1);
  });

  it("a build under the wallclock is returned and cached as before", async () => {
    const { mgr, build } = fakeManager();
    const q = "How does the billing service invoice PDF export layout work here";
    const r = await buildTurnContextCached(mgr, input(q));
    expect(r.memoryContext).toBe("build-1");
    expect(build).toHaveBeenCalledTimes(1);
  });
});

describe("buildTurnContextCached for a continued utterance", () => {
  beforeEach(() => clearTurnContextCache());
  afterEach(() => {
    clearTurnContextCache();
    vi.useRealTimers();
  });

  const first = "So I run a supplement store";
  const second = `${first} and I need something that tells us when inventory is low`;
  const third = `${second} and works out what to reorder from each vendor every week`;

  it("reuses the context built for the earlier words, through each further continuation", async () => {
    const { mgr, build } = fakeManager();
    await buildTurnContextCached(mgr, input(first));
    const r2 = await buildTurnContextCached(mgr, input(second), { continues: first });
    const r3 = await buildTurnContextCached(mgr, input(third), { continues: second });
    expect(build).toHaveBeenCalledTimes(1);
    expect(r2.memoryContext).toBe("build-1");
    expect(r3.memoryContext).toBe("build-1");
  });

  it("rebuilds the same longer message when it is not a continuation", async () => {
    const { mgr, build } = fakeManager();
    await buildTurnContextCached(mgr, input(first));
    await buildTurnContextCached(mgr, input(second));
    expect(build).toHaveBeenCalledTimes(2);
  });

  it("rebuilds when the entry was built for other words than the ones continued", async () => {
    const { mgr, build } = fakeManager();
    await buildTurnContextCached(mgr, input("Open the mobile app push notification permission prompt flow"));
    await buildTurnContextCached(mgr, input(second), { continues: first });
    expect(build).toHaveBeenCalledTimes(2);
  });

  it("a long monologue still rebuilds once the entry is 45 seconds old", async () => {
    vi.useFakeTimers();
    const { mgr, build } = fakeManager();
    await buildTurnContextCached(mgr, input(first));
    await vi.advanceTimersByTimeAsync(30_000);
    await buildTurnContextCached(mgr, input(second), { continues: first });
    await vi.advanceTimersByTimeAsync(20_000);
    const r3 = await buildTurnContextCached(mgr, input(third), { continues: second });
    expect(build).toHaveBeenCalledTimes(2);
    expect(r3.memoryContext).toBe("build-2");
  });
});

// The fingerprint's words were cut at everything outside a-z and 0-9, so a
// message in another script had none: every one got the same fingerprint, and a
// new topic was answered with the last topic's memories.
describe("buildTurnContextCached in every script", () => {
  beforeEach(() => clearTurnContextCache());
  afterEach(() => clearTurnContextCache());

  async function buildsFor(first: string, second: string): Promise<number> {
    clearTurnContextCache();
    const { mgr, build } = fakeManager();
    await buildTurnContextCached(mgr, input(first));
    await buildTurnContextCached(mgr, input(second, [first]));
    return build.mock.calls.length;
  }

  it.each([
    ["Russian", "Как настроить экспорт счетов в PDF для магазина", "Напомни, когда у мамы день рождения и что ей подарить"],
    ["Russian, no Latin letters", "Давай обсудим поездку в горы на выходных", "Какие лекарства мне прописал врач в марте"],
    ["Hindi", "मुझे दुकान का बिल बनाने में मदद करो", "मेरी बहन का जन्मदिन कब है"],
    ["Arabic", "ساعدني في ترتيب رحلة إلى الجبال", "ما هي الأدوية التي وصفها الطبيب"],
    ["Chinese", "帮我安排周末去山里的旅行", "医生三月份给我开了什么药"],
    ["Japanese", "週末の山への旅行を計画して", "三月に医者が処方した薬は何ですか"],
  ])("rebuilds when a message in %s turns to another topic", async (_script, first, pivot) => {
    expect(await buildsFor(first, pivot)).toBe(2);
  });

  it.each([
    ["Russian", "Давай обсудим поездку в горы на выходных", "давай обсудим поездку в горы на выходных!"],
    ["Chinese", "帮我安排周末去山里的旅行", "帮我安排周末去山里的旅行。"],
  ])("reuses the context for the same words in %s", async (_script, first, again) => {
    expect(await buildsFor(first, again)).toBe(1);
  });

  // What English messages did before the split read every script.
  it.each([
    ["the same words, other case and punctuation", "How does the invoice PDF export work?", "how does the invoice, PDF export work", 1],
    ["the same words in another order", "fix the billing invoice export", "export the billing invoice: fix", 1],
    ["one-letter words are not counted", "make a plan for the store", "make plan for the store", 1],
    ["an underscore and a hyphen cut a word", "run send_email for re-order v2", "run send email for re order v2", 1],
    ["one word changed", "show me the sales report for March", "show me the sales report for April", 1],
    ["another topic", "show me the sales report for March", "what did the doctor prescribe", 2],
    ["no words at all", "?!", "...", 1],
  ])("English is unchanged: %s", async (_case, first, second, builds) => {
    expect(await buildsFor(first, second)).toBe(builds);
  });
});
