import { describe, expect, it } from "vitest";
import { warmPoolMcpTag } from "./spawn.js";

// Each warm process deletes its MCP config file when it exits: two processes
// of one chat must never write the same file.
describe("warmPoolMcpTag", () => {
  it("gives two warm processes of one chat two config files", () => {
    const a = warmPoolMcpTag("chat-1");
    const b = warmPoolMcpTag("chat-1");
    expect(a).not.toBe(b);
    expect(a.startsWith("warmpool-chat-1-")).toBe(true);
  });
});
