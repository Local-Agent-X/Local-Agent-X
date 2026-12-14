// The desktop's search across chats against the phone's half of the contract
// (vendor/sessions.ts). The phone's drawer search reads GET /api/sessions/search over
// the tunnel; a hit the desktop shapes differently would leave its results empty.

import { describe, expect, it } from "vitest";
import type { SessionSearchHit as DesktopHit } from "../routes/sessions.js";
import { parseSessionSearch, SESSION_SEARCH_MIN_CHARS } from "./vendor/protocol.js";

describe("search contract with the phone", () => {
  it("a desktop search hit parses on the phone, with its first match's words", () => {
    const results: DesktopHit[] = [
      { sessionId: "chat-1", title: "Taxes", matches: [{ role: "user", snippet: "file my tax return", index: 4 }, { role: "assistant", snippet: "tax", index: 5 }] },
    ];
    expect(parseSessionSearch({ results, query: "tax" })).toEqual([
      { sessionId: "chat-1", title: "Taxes", snippet: "file my tax return", matches: 2 },
    ]);
  });

  it("the phone asks only for what the desktop searches", () => {
    // The route refuses a query shorter than two characters (routes/sessions.ts).
    expect(SESSION_SEARCH_MIN_CHARS).toBe(2);
  });
});
