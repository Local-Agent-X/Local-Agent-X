// A personal agent in command (agents/types.ts inCommand, owner 2026-12-19):
// its own switch, not the owner's mode. On, its cards are answered as Agent in
// Command answers the owner's (yes to an action, refused for a secret going
// out), money still asks, a card about a planted-looking instruction it read
// still asks, and it never gets the owner's controls. Off, it keeps its cards
// even while the owner's mode is on.
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { AGENT_IN_COMMAND, saveProfileName } from "./profile-store.js";
import { commandAnswer, commandedTurn, inCommand } from "./agent-in-command.js";
import { writeOp } from "../ops/op-store.js";
import type { Op } from "../ops/types.js";
import { _setAgentBindingsForTest, createAgentBindingStore, setBoundAgentSource, type BoundAgentSource } from "../session/agent-binding.js";

let dir: string;
const prev = process.env.LAX_DATA_DIR;
let commanded = true;

function op(id: string): string {
  writeOp({
    id, type: "scheduled_mission", task: "next experiment", contextPack: {} as Op["contextPack"], lane: "background",
    retryPolicy: { maxRecoveryAttempts: 1, backoffMs: [1] }, ownerId: "local-user", visibility: "private",
    status: "running", createdAt: new Date().toISOString(), attemptCount: 0,
  } as Op);
  return id;
}

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "lax-agent-command-"));
  process.env.LAX_DATA_DIR = dir;
  saveProfileName("Safe");
  commanded = true;
  const bindings = createAgentBindingStore(join(dir, "bindings.json"));
  _setAgentBindingsForTest(bindings);
  bindings.set("field-rita-run", "tpl-rita");
  setBoundAgentSource({
    freedoms: () => ({ risks: [], firstContact: false, privateToPublic: false, ...(commanded ? { inCommand: true } : {}) }),
    toolRefusal: () => undefined, secretRefusal: () => undefined, connectors: () => [],
    identity: () => "Rita", label: () => ({ name: "Rita" }),
  } as BoundAgentSource);
});
afterEach(() => {
  _setAgentBindingsForTest(null);
  setBoundAgentSource(null);
  if (prev === undefined) delete process.env.LAX_DATA_DIR; else process.env.LAX_DATA_DIR = prev;
  rmSync(dir, { recursive: true, force: true });
});

const run = () => ({ sessionId: "field-rita-run", callContext: "cron" as const, operationId: op("op-rita-1") });

describe("a personal agent in command", () => {
  it("runs its actions in a scheduled run with the owner's mode off", () => {
    expect(inCommand(run())).toBe(true);
    expect(commandAnswer("action", run())).toBe("run");
    expect(commandAnswer("vault-secret", run())).toBe("run");
  });

  it("refuses a secret going out, and money, a red review and a planted instruction still ask", () => {
    expect(commandAnswer("secret", run())).toBe("refuse");
    expect(commandAnswer("money", run())).toBeNull();
    expect(commandAnswer("override", run())).toBeNull();
    expect(commandAnswer("exposed", run())).toBeNull();
  });

  it("never gets the owner's controls in its chat", () => {
    expect(commandedTurn({ sessionId: "field-rita-run", callContext: "local" })).toBe(false);
  });

  it("switched off, it keeps its cards even while the owner's mode is on", () => {
    commanded = false;
    saveProfileName(AGENT_IN_COMMAND, true);
    expect(inCommand(run())).toBe(false);
    expect(commandAnswer("action", run())).toBeNull();
  });
});
