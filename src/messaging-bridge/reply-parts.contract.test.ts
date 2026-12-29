// A long reply's parts, as each channel with durable delivery reports them:
// which part names are checked and acknowledged, in what order around the
// sends, and how long the channel waits between parts. The names are stored in
// delivery receipts, so a reply half-delivered before an update resumes after it.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("../bridge-voice/index.js", () => ({
  getVoicePref: () => false,
  isFfmpegAvailable: async () => true,
  splitForVoiceChunks: () => [],
  encodeWavToOgg: async () => Buffer.from("ogg"),
}));
vi.mock("../voice/index.js", () => ({ synthesize: async () => ({ audio: Buffer.from("wav"), unsaid: false }) }));

const { dispatchReply } = await import("../telegram-bridge/inbound.js");
const { dispatchReplyToJid } = await import("../whatsapp-bridge/voice-reply.js");

type Progress = NonNullable<Parameters<typeof dispatchReply>[4]>;
/** The provider's side of one send: true when it takes the part. */
type Provider = (chunk: string) => boolean;

const channels: Record<string, (text: string, progress: Progress, provider: Provider) => Promise<boolean>> = {
  telegram: (text, progress, provider) => {
    vi.stubGlobal("fetch", vi.fn(async (_url: string, init: RequestInit) => {
      const ok = provider(JSON.parse(String(init.body)).text);
      return { json: async () => ({ ok, description: ok ? undefined : "Too Many Requests" }) };
    }));
    return dispatchReply("token", "42", text, text, progress);
  },
  whatsapp: (text, progress, provider) => dispatchReplyToJid(
    { sendToJid: async (_jid, chunk) => provider(chunk), sendVoiceToJid: async () => false },
    "jid", "1555", { text, ...progress },
  ),
};

const LONG = "a".repeat(4000) + "b".repeat(4000) + "c";
const NO_PLAN_WRITES = async () => { throw new Error("the plan was already written"); };

beforeEach(() => { vi.useFakeTimers(); });
afterEach(() => { vi.useRealTimers(); vi.unstubAllGlobals(); });

/** Run one delivery to its end, timers included; a throw is returned, not raised. */
async function settle(delivery: Promise<boolean>): Promise<boolean | Error> {
  const outcome = delivery.catch((error: Error) => error);
  await vi.runAllTimersAsync();
  return outcome;
}

describe.each(Object.keys(channels))("%s reply parts", (channel) => {
  describe.each([
    { prefix: "text", plan: { mode: "text" as const } },
    { prefix: "fallback-text", plan: { mode: "fallback" as const, fallbackText: LONG } },
  ])("stored under $prefix", ({ prefix, plan }) => {
    function recorder(completed: Set<string>) {
      const calls: string[] = [];
      const progress: Progress = {
        isDeliveryPartComplete: (part) => { calls.push(`check ${part}`); return completed.has(part); },
        acknowledgeDeliveryPart: async (part) => { calls.push(`ack ${part}`); completed.add(part); },
        readDeliveryPlan: () => plan,
        writeDeliveryPlan: NO_PLAN_WRITES,
      };
      return { calls, progress };
    }

    it("checks, sends and acknowledges each part in order", async () => {
      const { calls, progress } = recorder(new Set());
      const provider: Provider = (chunk) => { calls.push(`send ${chunk[0]}${chunk.length}`); return true; };
      expect(await settle(channels[channel](LONG, progress, provider))).toBe(true);
      expect(calls).toEqual([
        `check ${prefix}:0`, "send a4000", `ack ${prefix}:0`,
        `check ${prefix}:1`, "send b4000", `ack ${prefix}:1`,
        `check ${prefix}:2`, "send c1", `ack ${prefix}:2`,
      ]);
    });

    it("stops at a refused part, and a retry resumes there", async () => {
      const { calls, progress } = recorder(new Set());
      let refuse = true;
      const provider: Provider = (chunk) => {
        calls.push(`send ${chunk[0]}${chunk.length}`);
        return !(refuse && chunk[0] === "b");
      };
      expect(await settle(channels[channel](LONG, progress, provider))).toBe(false);
      expect(calls.splice(0)).toEqual([
        `check ${prefix}:0`, "send a4000", `ack ${prefix}:0`,
        `check ${prefix}:1`, "send b4000",
      ]);
      refuse = false;
      expect(await settle(channels[channel](LONG, progress, provider))).toBe(true);
      expect(calls).toEqual([
        `check ${prefix}:0`,
        `check ${prefix}:1`, "send b4000", `ack ${prefix}:1`,
        `check ${prefix}:2`, "send c1", `ack ${prefix}:2`,
      ]);
    });
  });

  const textPlan: Progress = { readDeliveryPlan: () => ({ mode: "text" }), writeDeliveryPlan: NO_PLAN_WRITES };

  it("waits 300 ms between the parts of a long reply", async () => {
    const sentAt: number[] = [];
    const start = Date.now();
    await settle(channels[channel](LONG, textPlan, () => { sentAt.push(Date.now() - start); return true; }));
    expect(sentAt).toEqual([0, 300, 600]);
  });

  it("does not wait after a reply that fits one part", async () => {
    const start = Date.now();
    expect(await settle(channels[channel]("short", textPlan, () => true))).toBe(true);
    expect(Date.now() - start).toBe(0);
  });
});

describe("a part whose acknowledgement fails", () => {
  const progress: Progress = {
    readDeliveryPlan: () => ({ mode: "text" }),
    acknowledgeDeliveryPart: async () => { throw new Error("claim lost"); },
  };

  it("leaves a Telegram reply undelivered without throwing", async () => {
    const provider = vi.fn(() => true);
    expect(await settle(channels.telegram(LONG, progress, provider))).toBe(false);
    expect(provider).toHaveBeenCalledTimes(1);
  });

  it("reaches the WhatsApp caller as the error", async () => {
    const provider = vi.fn(() => true);
    expect(await settle(channels.whatsapp(LONG, progress, provider))).toEqual(new Error("claim lost"));
    expect(provider).toHaveBeenCalledTimes(1);
  });
});
