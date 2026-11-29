// The judge's browser had no clipboard access, so an app's Copy button failed
// there and a working "Copied" was scored as "Couldn't copy" (Shop Helper's
// embed scenario, 2026-11-29). Real browser and a real local page.
import { createServer, type Server } from "node:http";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { openPageWithConsoleCapture } from "./smoke.js";

let server: Server;
let url = "";

beforeAll(async () => {
  server = createServer((_q, s) => { s.setHeader("content-type", "text/html"); s.end("<button>Copy</button>"); });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  url = `http://127.0.0.1:${(server.address() as { port: number }).port}/`;
});
afterAll(() => { server.close(); });

describe("the judge's browser", () => {
  it("lets a page copy to the clipboard and read it back", async () => {
    let opened: Awaited<ReturnType<typeof openPageWithConsoleCapture>>;
    try { opened = await openPageWithConsoleCapture(); } catch { return; /* no browser on this machine */ }
    try {
      await opened.page.goto(url);
      const result = await opened.page.evaluate(async () => {
        const clipboard = (globalThis as unknown as { navigator: { clipboard: { writeText(t: string): Promise<void>; readText(): Promise<string> } } }).navigator.clipboard;
        await clipboard.writeText("snippet");
        return clipboard.readText();
      });
      expect(result).toBe("snippet");
    } finally {
      await opened.close();
    }
  }, 60_000);
});
