// A private chat sends nothing to a cloud AI model, ever; its tools stay
// available (owner, 2026-12-14). Worker parity audit, chunk 16.
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PROVIDER_IDS } from "../providers/provider-ids.js";
import {
  isCloudModelTarget, isPrivateSession, markSessionPrivate, privateSessionInScope,
  PrivateSessionRefusal, refuseCloudModelSend, runForSession,
} from "./private-session.js";

let dir: string;
const before = process.env.LAX_DATA_DIR;
beforeEach(() => { dir = mkdtempSync(join(tmpdir(), "lax-private-")); process.env.LAX_DATA_DIR = dir; });
afterEach(() => {
  if (before === undefined) delete process.env.LAX_DATA_DIR; else process.env.LAX_DATA_DIR = before;
  rmSync(dir, { recursive: true, force: true });
});

describe("isCloudModelTarget", () => {
  it("only a local runtime on this machine serving its own model stays: every provider decided", () => {
    const onBox = new Set(["local", "custom"]);
    for (const provider of PROVIDER_IDS) {
      expect(isCloudModelTarget({ provider, baseUrl: "http://127.0.0.1:11434" }), provider).toBe(!onBox.has(provider));
    }
    expect(isCloudModelTarget({ provider: "ollama", baseUrl: "http://localhost:11434", model: "qwen3.8:27b" })).toBe(false);
  });

  it("a local endpoint on another machine, and an Ollama cloud model on loopback, leave the machine", () => {
    expect(isCloudModelTarget({ provider: "local", baseUrl: "http://192.168.1.20:11434" })).toBe(true);
    expect(isCloudModelTarget({ provider: "custom", baseUrl: "https://api.example.com/v1" })).toBe(true);
    expect(isCloudModelTarget({ provider: "ollama", baseUrl: "http://127.0.0.1:11434", model: "gpt-oss:120b-cloud" })).toBe(true);
    expect(isCloudModelTarget({ provider: "ollama", baseUrl: "http://127.0.0.1:11434", model: "gemma4:31b-cloud" })).toBe(true);
  });
});

describe("a private chat's scope", () => {
  it("is marked for good, and only that chat is", () => {
    markSessionPrivate("chat-abc");
    expect(isPrivateSession("chat-abc")).toBe(true);
    expect(isPrivateSession("chat-other")).toBe(false);
    expect(isPrivateSession("../escape")).toBe(false);
  });

  it("refuses a cloud model send inside it, with the reason, and lets a local one through", async () => {
    markSessionPrivate("chat-abc");
    await runForSession("chat-abc", async () => {
      await Promise.resolve();
      expect(privateSessionInScope()).toBe("chat-abc");
      expect(() => refuseCloudModelSend("The chat model", { provider: "anthropic", model: "claude-opus-5" }))
        .toThrow(PrivateSessionRefusal);
      expect(() => refuseCloudModelSend("The chat model", { provider: "ollama", baseUrl: "http://127.0.0.1:11434", model: "qwen3.8:27b" }))
        .not.toThrow();
    });
  });

  it("does nothing outside a private chat's work", () => {
    expect(() => refuseCloudModelSend("The chat model", { provider: "anthropic" })).not.toThrow();
    runForSession("chat-plain", () => {
      expect(privateSessionInScope()).toBeNull();
      expect(() => refuseCloudModelSend("The chat model", { provider: "openai" })).not.toThrow();
    });
  });

  it("stays private when work inside it runs as another session (a worker)", () => {
    markSessionPrivate("chat-abc");
    runForSession("chat-abc", () => runForSession("agent-run-1", () => {
      expect(() => refuseCloudModelSend("A worker", { provider: "codex" })).toThrow(PrivateSessionRefusal);
    }));
  });
});
