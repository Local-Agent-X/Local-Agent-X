/**
 * /ws/browser: the Browser panel's live view, for a page that is not the
 * desktop app (a server with no screen, seen from another computer's browser).
 * Operator only, like the chat's socket. A binary frame is a picture; text is
 * JSON. Messages can carry what the owner types into a page, so none is logged.
 */
import type { Server } from "node:http";
import { createLogger } from "../../logger.js";
import { serveOperatorSocket } from "../../server/ws-operator-auth.js";
import { LiveView } from "./live-view.js";

const logger = createLogger("browser.live-view");
const MAX_MESSAGE_BYTES = 128 * 1024;

export function setupBrowserLiveSocket(server: Server, operatorToken: string): void {
  serveOperatorSocket(server, { path: "/ws/browser", operatorToken, maxPayloadBytes: MAX_MESSAGE_BYTES, logger, tag: "browser-live" }, (ws) => {
    const view = new LiveView({
      frame: (jpeg) => { if (ws.readyState === ws.OPEN) ws.send(jpeg, { binary: true }); },
      send: (message) => { if (ws.readyState === ws.OPEN) ws.send(JSON.stringify(message)); },
    });
    ws.on("message", (data, isBinary) => {
      if (isBinary) return;
      let message: unknown;
      try { message = JSON.parse(String(data)); } catch { return; }
      if (!message || typeof message !== "object") return;
      view.handle(message as Record<string, unknown>).catch((e: Error) => logger.warn(`a live view request failed: ${e.name}`));
    });
    const leave = () => { view.close().catch((e: Error) => logger.warn(`closing a live view failed: ${e.name}`)); };
    ws.on("close", leave);
    ws.on("error", () => { /* close follows */ });
  });
}
