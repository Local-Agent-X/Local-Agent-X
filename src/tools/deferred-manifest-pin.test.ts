import { beforeEach, describe, expect, it } from "vitest";
import type { ToolDefinition } from "../types.js";
import { _resetDeferredManifestPinsForTests, sessionDeferredManifest } from "./deferred-manifest-pin.js";
import { buildDeferredToolManifest } from "./tool-prompt-builder.js";

const tool = (name: string) =>
  ({ name, description: `${name} does a thing.`, parameters: { type: "object", properties: {} }, execute: async () => ({ content: "" }) }) as unknown as ToolDefinition;
const catalog = ["read", "write", "browser", "calendar_add", "email_send"].map(tool);
const named = (...names: string[]) => catalog.filter((t) => names.includes(t.name));

beforeEach(() => _resetDeferredManifestPinsForTests());

// The manifest sits in the system text ahead of the history; a byte that moves
// re-reads the whole prompt on a local runtime (7-10 s on qwen4, 2026-12-07).
describe("a chat's deferred-tool manifest", () => {
  it("keeps its bytes when the model loads a listed tool by tool_search", () => {
    const first = sessionDeferredManifest("chat-1", catalog, named("read", "write"));
    const afterLoad = sessionDeferredManifest("chat-1", catalog, named("read", "write", "calendar_add"));
    expect(afterLoad).toBe(first);
    expect(first).toContain("calendar_add");
  });

  it("is rebuilt when a tool leaves the loaded set, so every deferred tool is named", () => {
    sessionDeferredManifest("chat-2", catalog, named("read", "write", "browser"));
    const after = sessionDeferredManifest("chat-2", catalog, named("read"));
    expect(after).toBe(buildDeferredToolManifest(catalog, named("read")));
    for (const name of ["write", "browser"]) expect(after).toContain(name);
  });

  it("is rebuilt when a listed tool can no longer be reached in the session", () => {
    sessionDeferredManifest("chat-3", catalog, named("read"));
    const reachable = catalog.filter((t) => t.name !== "email_send");
    const after = sessionDeferredManifest("chat-3", reachable, named("read"));
    expect(after).not.toContain("email_send");
  });

  it("keeps each chat's own manifest", () => {
    const a = sessionDeferredManifest("chat-a", catalog, named("read"));
    const b = sessionDeferredManifest("chat-b", catalog, named("read", "write", "browser"));
    expect(sessionDeferredManifest("chat-a", catalog, named("read", "write"))).toBe(a);
    expect(b).not.toBe(a);
  });

  it("without a chat, is built fresh each time", () => {
    sessionDeferredManifest(undefined, catalog, named("read"));
    expect(sessionDeferredManifest(undefined, catalog, named("read", "write"))).toBe(buildDeferredToolManifest(catalog, named("read", "write")));
  });

  it("tells the model a listed tool that is already loaded is called directly", () => {
    expect(sessionDeferredManifest("chat-4", catalog, named("read"))).toMatch(/already among your loaded tools is called directly/);
  });
});
