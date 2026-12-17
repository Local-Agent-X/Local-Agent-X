import { describe, expect, it, vi } from "vitest";
import { Readable } from "node:stream";
import { handleWhatsappRoutes } from "./whatsapp.js";
import { sanitizeNumbers } from "../../whatsapp-bridge/allowed-numbers.js";
import type { ServerContext } from "../../server-context.js";

type Args = Parameters<typeof handleWhatsappRoutes>;

// Who may message the agent on WhatsApp: the answer is the list that was
// kept, and every open tab hears about the change.
describe("POST /api/whatsapp/allowed-numbers", () => {
  it("answers with the sanitized list and tells open tabs", async () => {
    let kept = new Set<string>();
    const bridge = {
      setAllowedNumbers: (numbers: string[]) => { kept = sanitizeNumbers(numbers); },
      getStatus: async () => ({ allowedNumbers: [...kept] }),
    };
    const broadcastAll = vi.fn();
    const req = Readable.from([Buffer.from(JSON.stringify({ numbers: ["+1 (555) 555-0199", "12", "not a number"] }))]) as Readable & { headers: Record<string, string> };
    req.headers = {};
    const res = {
      status: 0,
      body: "",
      writeHead(status: number) { res.status = status; return res; },
      setHeader() { return res; },
      end(chunk?: string) { if (chunk) res.body = chunk; return res; },
    };
    const ctx = { whatsappBridge: bridge, broadcastAll } as unknown as ServerContext;
    await handleWhatsappRoutes("POST", new URL("http://127.0.0.1/api/whatsapp/allowed-numbers"), req as unknown as Args[2], res as unknown as Args[3], ctx, "operator");
    expect(res.status).toBe(200);
    expect(JSON.parse(res.body)).toEqual({ ok: true, numbers: ["15555550199"] });
    expect(broadcastAll).toHaveBeenCalledWith(expect.objectContaining({ type: "settings_changed" }));
  });
});
