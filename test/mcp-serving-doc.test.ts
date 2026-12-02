// docs/mcp-serving.md tells the owner which control to press in the serving
// panel and the "Add another Agent X" box. Each label it names in bold must be
// one the panel draws, so a renamed button fails here instead of leaving the
// guide pointing at nothing.
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";

const read = (p: string) => readFileSync(join(process.cwd(), p), "utf8");

/** What the panel draws: its markup and both scripts, with JS-escaped quotes read as quotes. */
const ui = ["public/app.html", "public/js/settings-mcp-serve.js", "public/js/settings-mcp-peer.js"]
  .map(read).join("\n").replace(/\\'/g, "'").replace(/&amp;/g, "&");

const doc = read("docs/mcp-serving.md");

/** The controls the guide sends the owner to, by the words on them. */
const LABELS = [
  "This machine as an MCP server",
  "Serve this machine's agent",
  "Answer my home network",
  "Pair another Agent X",
  "Add another Agent X",
  "The codes match",
  "Allow",
  "Paired Agent X machines",
  "New address",
  "Turns a day",
  "Activity",
  "Revoke",
  "Forget",
];

describe("docs/mcp-serving.md names the serving panel's own controls", () => {
  it.each(LABELS)("%s is in the guide, in bold, and on the panel", (label) => {
    expect(doc).toContain(`**${label}`);
    expect(ui).toContain(label);
  });

  it("names the panel's place in Settings as the app does", () => {
    expect(doc).toContain("Settings, Tools & Integrations");
    expect(read("public/app.html")).toMatch(/Tools &amp; Integrations|Tools & Integrations/);
  });
});
