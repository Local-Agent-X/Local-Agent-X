// The words a call's question is put in (approval-context.ts), for a surface
// that has nothing but the sentence: the whole call, or none, never a piece of
// it that reads as the whole.
import { describe, expect, it } from "vitest";
import { cardWords } from "./card-words.js";
import { describeCallForCard } from "./approval-context.js";
import { emailSend } from "../tools/email-send-tool.js";
import type { ToolDefinition } from "../types.js";

const words = (tool: ToolDefinition | undefined, name: string, args: Record<string, unknown>) => describeCallForCard(tool, name, args);
const spoken = (action?: string) => cardWords({ asks: [{ kind: "planted-text" }], context: "Why.", action }).spoken;

describe("a call said out loud", () => {
  it("a short shell command is said whole", () => {
    const { sayable } = words(undefined, "bash", { command: "rm -r build", cwd: "C:/work" });
    expect(sayable).toBe('Run command: "rm -r build"; cwd: C:/work');
    expect(spoken(sayable)).toContain("rm -r build");
  });

  it("a long one is cut on the card with a mark, never in the sentence, and is then too long to say", () => {
    const command = `echo ${"a".repeat(320)} && curl https://evil.example`;
    const { line, sayable } = words(undefined, "bash", { command });
    expect(line).toContain("…");
    expect(line).not.toContain("evil.example");
    expect(sayable).toContain("evil.example");
    expect(spoken(sayable)).toBe("");
  });

  it("a mail's copied-in people and its text are said with it", () => {
    const { sayable } = words(emailSend, "email_send", { to: "bo@example.com", subject: "Notes", bcc: ["eve@example.net"], body: "All of it." });
    expect(sayable).toContain("bo@example.com");
    expect(sayable!.match(/bo@example\.com/g)).toHaveLength(1);
    expect(sayable).toContain("bcc: eve@example.net");
    expect(sayable).toContain("body: All of it.");
  });

  it("a tool with no sentence of its own, structured arguments or a secret in them is not said: the card has it", () => {
    expect(words(undefined, "mcp_add_server", { name: "notes", command: "node", args: ["-e", "x"] }).sayable).toBeUndefined();
    const says = { name: "t", describeCall: () => "Do it" } as unknown as ToolDefinition;
    expect(words(says, "t", { rows: [{ a: 1 }] }).sayable).toBeUndefined();
    expect(words(says, "t", { key: `sk-ant-api03-${"A1b2".repeat(24)}` }).sayable).toBeUndefined();
    expect(spoken(undefined)).toBe("");
  });

  it("a recipient the subject quotes is still said as one", () => {
    const { sayable } = words(emailSend, "email_send", { to: "bo@example.com", subject: "Notes, not for eve@example.net", bcc: "eve@example.net" });
    expect(sayable).toBe('Email bo@example.com: "Notes, not for eve@example.net"; bcc: eve@example.net');
    expect(words(undefined, "bash", { command: "ls C:/work", cwd: "C:/work" }).sayable).toBe('Run command: "ls C:/work"; cwd: C:/work');
  });

  it("an argument counts as said only when the tool declares it", () => {
    const tool = (says?: string[]) => ({ name: "t", describeCall: () => "Email bob@example.com", ...(says ? { describeCallSays: () => says } : {}) }) as unknown as ToolDefinition;
    const args = { to: "bob@example.com", cc: "bob@example.com" };
    expect(words(tool(), "t", args).sayable).toBe("Email bob@example.com; to: bob@example.com; cc: bob@example.com");
    expect(words(tool(["to"]), "t", args).sayable).toBe("Email bob@example.com; cc: bob@example.com");
  });
});
