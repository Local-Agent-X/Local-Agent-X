// A reply body read whole is refused past its cap, whatever size its chunks.
import { describe, expect, it } from "vitest";

import { readCappedText, ReplyTooLarge } from "./capped-body.js";

function stream(chunks: readonly string[]): ReadableStream<Uint8Array> {
  const encoder = new TextEncoder();
  return new ReadableStream<Uint8Array>({
    start(controller) {
      for (const c of chunks) controller.enqueue(encoder.encode(c));
      controller.close();
    },
  });
}

describe("readCappedText", () => {
  it("reads a body whole, and refuses one past the cap", async () => {
    await expect(readCappedText(stream(["{\"a\":", "1}"]), 1024)).resolves.toBe("{\"a\":1}");
    await expect(readCappedText(null, 1024)).resolves.toBe("");
    await expect(readCappedText(stream(["x".repeat(10), "y".repeat(10)]), 15)).rejects.toThrow(ReplyTooLarge);
  });

  it("names the cap in KB or MB", () => {
    expect(new ReplyTooLarge(64 * 1024).message).toBe("The server's reply exceeded 64 KB");
    expect(new ReplyTooLarge(10 * 1024 * 1024).message).toBe("The server's reply exceeded 10 MB");
  });
});
