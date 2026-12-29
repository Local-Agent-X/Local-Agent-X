/**
 * One admission path for both ways an op's tool set widens mid-flight: a
 * tool_search hit, and (EXP-20) a call by name to a tool the schema does not
 * carry. Presence is the op's schema set; the delegated denylist holds either
 * way; an unknown name loads nothing and leaves the call to the ordinary
 * unknown-tool corrective.
 */
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { ToolDefinition } from "../types.js";
import { unifiedRegistry } from "../tools/registry.js";
import { augmentByName, augmentFromToolSearch, canCallByName } from "./tool-augmentation.js";
import { writeOp } from "../ops/op-store.js";
import type { Op } from "../ops/types.js";
import { limitWorkerTools, setSessionAllowedTools } from "../session/policy.js";

function tool(name: string): ToolDefinition {
  return { name, description: `${name} does a thing.`, parameters: { type: "object", properties: {} }, execute: async () => ({ content: "" }) } as unknown as ToolDefinition;
}

let seq = 0;
const opId = () => `op_augment_test_${seq++}`;

beforeEach(() => {
  unifiedRegistry._resetForTesting();
  for (const n of ["read", "grep", "delete_file", "restore_file", "write", "op_submit_async"]) unifiedRegistry.register(tool(n));
});
afterEach(() => unifiedRegistry._resetForTesting());

describe("augmentByName — a call to a tool the schema does not carry", () => {
  it("loads a registered tool into the executable map and re-registers the op's schema, once", () => {
    const toolMap = new Map([["read", tool("read")]]);
    const registered: ToolDefinition[][] = [];
    const id = opId();
    expect(augmentByName("delete_file", id, toolMap, (t) => registered.push(t))).toBe(true);
    expect([...toolMap.keys()]).toEqual(["read", "delete_file"]);
    expect(registered).toHaveLength(1);
    expect(registered[0].map((t) => t.name)).toEqual(["read", "delete_file"]);
    // Already present: nothing to do, nothing re-registered.
    expect(augmentByName("delete_file", id, toolMap, (t) => registered.push(t))).toBe(false);
    expect(registered).toHaveLength(1);
  });

  it("an unknown name loads nothing — the unknown-tool corrective stays the answer for it", () => {
    const toolMap = new Map([["read", tool("read")]]);
    expect(augmentByName("delet_file", opId(), toolMap)).toBe(false);
    expect(augmentByName("", opId(), toolMap)).toBe(false);
    expect([...toolMap.keys()]).toEqual(["read"]);
  });

  // The scheduled-job runner leaves the mission_schedule_* tools off the job's
  // list. That alone did not hold: a job that called one by name had it loaded
  // here, because only a delegated worker's denylist was checked. Each tool's
  // row refuses the cron context (`deniedIn.cron`), and loading reads it.
  it("a scheduled job cannot name its way to a tool its row refuses a job; a chat can", () => {
    for (const name of ["mission_schedule_create", "mission_schedule_list"]) {
      unifiedRegistry.register(tool(name));
      const jobTools = new Map([["read", tool("read")]]);
      expect(canCallByName(name, opId(), jobTools, "cron"), name).toBe(false);
      expect(augmentByName(name, opId(), jobTools, undefined, "cron"), name).toBe(false);
      expect([...jobTools.keys()]).toEqual(["read"]);
      // A tool no row refuses loads for a job as it does anywhere.
      expect(augmentByName("grep", opId(), jobTools, undefined, "cron")).toBe(true);

      const chatTools = new Map([["read", tool("read")]]);
      expect(augmentByName(name, opId(), chatTools, undefined, "local"), name).toBe(true);
    }
  });

  it("a delegated worker cannot name its way to a denied tool, and can still name an allowed one", () => {
    const toolMap = new Map([["read", tool("read")]]);
    // Denied for delegated workers: orchestration, and every worktree-required
    // write — restore_file included, it re-materializes bytes on disk.
    for (const denied of ["op_submit_async", "write", "delete_file", "restore_file"]) {
      expect(augmentByName(denied, opId(), toolMap, undefined, "delegated"), denied).toBe(false);
    }
    expect([...toolMap.keys()]).toEqual(["read"]);
    // A read-only tool is fine.
    expect(augmentByName("grep", opId(), toolMap, undefined, "delegated")).toBe(true);
    expect([...toolMap.keys()]).toEqual(["read", "grep"]);
  });
});

// The request's starting set drops a row's hiddenFrom.ide tools for an
// in-editor session (filterToolsForSession); a mid-request load has to hold the
// same line, or tool_search hands the editor chat the worker tools back.
describe("a tool kept out of the op's session is not loaded mid-request", () => {
  function opFor(sessionId: string): string {
    const id = opId();
    writeOp({ id, type: "chat_turn", task: "t", lane: "chat", status: "running", sessionId } as unknown as Op);
    return id;
  }

  it("an in-editor session cannot load agent_spawn by name or by search; a chat session can", () => {
    unifiedRegistry.register(tool("agent_spawn"));
    const ide = opFor("ide-myapp");
    const ideMap = new Map([["read", tool("read")]]);
    expect(augmentByName("agent_spawn", ide, ideMap)).toBe(false);
    augmentFromToolSearch(JSON.stringify([{ name: "agent_spawn" }]), ide, ideMap);
    expect([...ideMap.keys()]).toEqual(["read"]);
    expect(canCallByName("agent_spawn", ide, ideMap, "local")).toBe(false);

    const chat = opFor("chat-abc");
    expect(augmentByName("agent_spawn", chat, new Map([["read", tool("read")]]))).toBe(true);
  });
});

describe("canCallByName answers what augmentByName would do, without loading anything", () => {
  it("offered, loadable, denied and unknown names", () => {
    const toolMap = new Map([["read", tool("read")]]);
    expect(canCallByName("read", opId(), toolMap, "delegated")).toBe(true);
    expect(canCallByName("grep", opId(), toolMap, "delegated")).toBe(true);
    expect(canCallByName("delete_file", opId(), toolMap, "delegated")).toBe(false);
    expect(canCallByName("delete_file", opId(), toolMap, "local")).toBe(true);
    expect(canCallByName("nope", opId(), toolMap, "local")).toBe(false);
    expect([...toolMap.keys()]).toEqual(["read"]);
  });
});

describe("a worker of a job with a tool limit", () => {
  it("loads only what the job may use, by a search or by name", () => {
    const [job, chat] = [`cron-${opId()}`, `chat-${opId()}`];
    setSessionAllowedTools(job, new Set(["grep"]));
    const loadedBy = (parent: string): string[] => {
      const id = opId();
      writeOp({ id, type: "delegated", lane: "interactive", status: "running", task: "x", sessionId: parent, canonical: { sessionId: parent, state: "running" }, runtimeDescriptor: { kind: "delegated-op", adapter: "provider-exact", sessionId: id, parentSessionId: parent } } as unknown as Op);
      limitWorkerTools(parent, id);
      const toolMap = new Map<string, ToolDefinition>();
      augmentFromToolSearch(JSON.stringify([{ name: "grep" }, { name: "read" }]), id, toolMap, undefined, "local");
      augmentByName("write", id, toolMap, undefined, "local");
      return [...toolMap.keys()];
    };
    expect(loadedBy(job)).toEqual(["grep"]);
    expect(loadedBy(chat)).toEqual(["grep", "read", "write"]);
  });
});

describe("augmentFromToolSearch keeps its shape on the shared path", () => {
  it("parses the search output, skips present and unknown names, registers the union", () => {
    const toolMap = new Map([["read", tool("read")]]);
    const registered: ToolDefinition[][] = [];
    augmentFromToolSearch(JSON.stringify([{ name: "delete_file" }, { name: "read" }, { name: "nope" }, { bogus: 1 }]), opId(), toolMap, (t) => registered.push(t));
    expect([...toolMap.keys()]).toEqual(["read", "delete_file"]);
    expect(registered[0].map((t) => t.name)).toEqual(["read", "delete_file"]);
    augmentFromToolSearch("No tools matched the query.", opId(), toolMap, (t) => registered.push(t));
    expect(registered).toHaveLength(1);
  });
});
