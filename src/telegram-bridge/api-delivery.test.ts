import { afterEach, describe, expect, it, vi } from "vitest";

import { sendMessage } from "./api.js";

afterEach(() => vi.unstubAllGlobals());

describe("Telegram multipart delivery progress", () => {
  it("skips accepted chunks and checkpoints each newly accepted chunk", async () => {
    const completed = new Set(["text:0"]);
    const acknowledge = vi.fn(async (part: string) => { completed.add(part); });
    const fetchMock = vi.fn().mockResolvedValue({ json: async () => ({ ok: true }) });
    vi.stubGlobal("fetch", fetchMock);

    await expect(sendMessage("token", "42", `${"a".repeat(4000)}b`, {
      isDeliveryPartComplete: part => completed.has(part), acknowledgeDeliveryPart: acknowledge,
    })).resolves.toBe(true);

    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(acknowledge).toHaveBeenCalledWith("text:1");
  });
});

describe("Telegram one-part send", () => {
  const bodies = (fetchMock: ReturnType<typeof vi.fn>) => fetchMock.mock.calls.map(([, init]) => JSON.parse(init.body));

  it("sends MarkdownV2, then plain text when Telegram cannot parse it", async () => {
    const fetchMock = vi.fn()
      .mockResolvedValueOnce({ json: async () => ({ ok: false, description: "Bad Request: can't parse entities" }) })
      .mockResolvedValueOnce({ json: async () => ({ ok: true }) });
    vi.stubGlobal("fetch", fetchMock);
    await expect(sendMessage("token", "42", "done\\.")).resolves.toBe(true);
    expect(bodies(fetchMock)).toEqual([
      { chat_id: "42", text: "done\\.", parse_mode: "MarkdownV2" },
      { chat_id: "42", text: "done." },
    ]);
  });

  it("reports any other refusal as unsent, without a retry", async () => {
    const fetchMock = vi.fn().mockResolvedValue({ json: async () => ({ ok: false, description: "Forbidden" }) });
    vi.stubGlobal("fetch", fetchMock);
    await expect(sendMessage("token", "42", "hi")).resolves.toBe(false);
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it("reports a network failure as unsent instead of throwing", async () => {
    vi.stubGlobal("fetch", vi.fn().mockRejectedValue(new Error("offline")));
    await expect(sendMessage("token", "42", "hi")).resolves.toBe(false);
  });
});
