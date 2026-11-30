// @vitest-environment happy-dom
//
// The model's provider refused a request for its images, and it was changed
// and sent again (src/canonical-loop/adapters/image-repair/). The chat says
// what changed: a `provider_retry` event carrying `repair` puts the sentence
// on the reply as a notice, once, kept on the saved row; the status line says
// it is sending again; a plain retry adds no notice.
import { describe, it, expect, beforeEach } from "vitest";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";

const here = dirname(fileURLToPath(import.meta.url));
const src = (f: string) => readFileSync(join(here, "../public/js/" + f), "utf8");
const g = globalThis as unknown as Record<string, unknown>;

type Notice = { id: string; kind?: string; text?: string };
const REPAIR = "The model's provider refused an image as too large, so Local Agent X made 1 image smaller, then sent the request again.";

function loadStore(): Record<string, (...a: unknown[]) => unknown> {
  for (const f of ["agentxos-timeline.js", "chat-stream-blocks.js", "chat-stream-reducer.js", "chat-stream-admit.js", "chat-stream-store.js", "chat-stream-finalize.js"]) {
    new Function(src(f))();
  }
  return (g.window as { ChatStreamStore: Record<string, (...a: unknown[]) => unknown> }).ChatStreamStore;
}

const retry = (over: Record<string, unknown> = {}) => ({
  type: "provider_retry", attempt: 2, of: 4, waitMs: 0, retryAt: Date.now(), reason: "imageTooLarge", durable: false, opId: "op-1", ...over,
});

describe("a repaired request in the chat", () => {
  beforeEach(() => { document.body.innerHTML = ""; });

  it("lands on the turn once as a notice, a replay adds none, and finalize keeps it on the saved row", () => {
    const store = loadStore();
    const sid = "sess-repair";
    store.startTurn(sid, 0);
    store.applyEvent(sid, retry({ repair: REPAIR, repairId: "r-1" }));
    store.applyEvent(sid, retry({ repair: REPAIR, repairId: "r-1" }));
    store.applyEvent(sid, { type: "stream", delta: "The chart shows…" });
    const entry = store.get(sid) as { notices: Notice[] };
    expect(entry.notices).toEqual([{ id: "ir-r-1", kind: "repair", text: REPAIR }]);
    store.applyEvent(sid, { type: "done" });
    const msg = store.promoteLiveToMessages(sid, { messages: [] }) as { _notices: Notice[] };
    expect(msg._notices).toEqual([{ id: "ir-r-1", kind: "repair", text: REPAIR }]);
  });

  it("two repairs in one op, both on attempt 2, give two notices", () => {
    const store = loadStore();
    const sid = "sess-two-repairs";
    store.startTurn(sid, 0);
    const later = "The model's provider refused the request for carrying too many images, so Local Agent X removed 3 images and told the model why, then sent the request again.";
    store.applyEvent(sid, retry({ repair: REPAIR, repairId: "r-1" }));
    store.applyEvent(sid, { type: "stream", delta: "Taking a screenshot." });
    store.applyEvent(sid, retry({ repair: later, reason: "imageCount", repairId: "r-2" }));
    expect((store.get(sid) as { notices: Notice[] }).notices).toEqual([
      { id: "ir-r-1", kind: "repair", text: REPAIR },
      { id: "ir-r-2", kind: "repair", text: later },
    ]);
  });

  it("a plain retry adds no notice", () => {
    const store = loadStore();
    const sid = "sess-plain";
    store.startTurn(sid, 0);
    store.applyEvent(sid, retry({ reason: "overload", waitMs: 8_000 }));
    expect((store.get(sid) as { notices: Notice[] }).notices).toEqual([]);
  });

  it("is drawn on the reply with its sentence", () => {
    g.esc = (s: unknown) => String(s ?? "");
    const { renderRepairNotice } = new Function(`${src("chat-render-notices.js")}; return { renderRepairNotice };`)() as { renderRepairNotice: (n: Notice) => HTMLElement };
    const el = renderRepairNotice({ id: "ir-r-1", kind: "repair", text: REPAIR });
    expect(el.className).toBe("repair-notice");
    expect(el.textContent).toBe(REPAIR);
  });

  it("the status line says it is sending again, with no countdown", () => {
    g.ChatStreamStore = { subscribeAll: () => () => {} };
    const text = new Function(`${src("chat-provider-retry.js")}; return window.providerRetryText;`)() as (n: unknown, now: number) => string;
    expect(text({ attempt: 2, of: 4, retryAt: 0, durable: false, repair: true }, 1_000)).toBe("Sending again with its images changed");
  });
});
