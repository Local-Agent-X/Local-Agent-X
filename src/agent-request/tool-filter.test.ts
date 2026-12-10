import { describe, expect, it } from "vitest";
import { TOOL_KEYWORD_MAP } from "./tool-filter.js";
import { collectRuntimeToolNames } from "../tools/runtime-tool-names.js";
import { toolsTagged } from "../tool-registry.js";

// A route whose tags select nothing and whose prefixes match no tool silently
// stops surfacing anything: five such routes (config_, skill_, mission_rollback_,
// mission_chain_, mission_template) sat dead after their tools were removed.
describe("every keyword route reaches a registered tool", () => {
  it("through each of its tags and each of its prefixes", async () => {
    const names = [...(await collectRuntimeToolNames())];
    const dead = TOOL_KEYWORD_MAP.flatMap((route) => [
      ...(route.tags ?? []).filter((tag) => !toolsTagged(tag).some((name) => names.includes(name))).map((tag) => `${route.keywords} tag ${tag}`),
      ...(route.toolPrefixes ?? []).filter((prefix) => !names.some((name) => name.startsWith(prefix))).map((prefix) => `${route.keywords} prefix ${prefix}`),
    ]);
    expect(dead).toEqual([]);
  });

  it("every route names something to surface", () => {
    expect(TOOL_KEYWORD_MAP.filter((route) => (route.tags ?? []).length + (route.toolPrefixes ?? []).length === 0)).toEqual([]);
  });
});

// Live 2026-12-10: a local model asked to change the background never saw the
// skin tool and dug through the app's own installed files for 74 commands.
describe("asking to change the app's look reaches the skin tool", () => {
  const routes = (message: string) => TOOL_KEYWORD_MAP
    .filter((route) => route.keywords.test(message) && !route.exclude?.test(message))
    .flatMap((route) => route.toolPrefixes ?? []);
  it.each([
    "change my background to this picture", "make a new theme using this", "Lets design a new theme for the app",
    "set this as my wallpaper", "put a castle background behind the chat", "switch skins",
  ])("%s", (message) => {
    expect(routes(message)).toContain("skin");
  });
  it.each([
    "run the build in the background", "start a background task for this", "check my email in the background every hour",
  ])("not for work that runs unattended: %s", (message) => {
    expect(routes(message)).not.toContain("skin");
  });
});

// Live 2026-12-10: "Show me the clip here in chat" never surfaced send_video,
// and a local model spent the turn copying the file into a made-up app folder.
describe("asking to see a clip reaches the video tools", () => {
  it.each(["Show me the clip here in chat", "send me the mp4", "play the video"])("%s", (message) => {
    const tags = TOOL_KEYWORD_MAP.filter((route) => route.keywords.test(message)).flatMap((route) => route.tags ?? []);
    expect(tags).toContain("video");
    expect(toolsTagged("video")).toContain("send_video");
  });
});
