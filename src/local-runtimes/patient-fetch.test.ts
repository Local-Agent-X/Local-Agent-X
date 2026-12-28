import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { describe, expect, it } from "vitest";
import { patientFetchInit } from "./patient-fetch.js";

describe("patientFetchInit", () => {
  it.each(["http://127.0.0.1:11434/v1", "http://127.0.0.1:1234/v1", "http://192.168.1.20:8000/v1"])("lifts the limits for a local model: %s", (url) => {
    expect(patientFetchInit(url)).toHaveProperty("dispatcher");
  });
  it.each([undefined, "https://api.openai.com/v1", "https://api.x.ai/v1", "https://ollama.com/v1"])("leaves a hosted one alone: %s", (url) => {
    expect(patientFetchInit(url)).toEqual({});
  });
  // Node's fetch refuses a dispatcher whose handler protocol it does not know,
  // on every request, so the option is proven against the real one.
  it("is accepted by this Node's own fetch", async () => {
    const server = createServer((_req, res) => { setTimeout(() => res.end("ok"), 50); });
    await new Promise<void>((done) => server.listen(0, "127.0.0.1", done));
    const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    try {
      expect(await (await fetch(base, { ...patientFetchInit(base), method: "POST", body: "{}" })).text()).toBe("ok");
    } finally {
      server.closeAllConnections();
      server.close();
    }
  });
});
