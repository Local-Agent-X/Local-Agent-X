// A user asked their agent how it knew their full name, which they said they
// never gave; the profile line held only the value, and the agent could not
// say (2026-12-16). Every profile write now records where its lines came from.
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { clearExternalIngestion, recordExternalIngestion } from "../data-lineage/external.js";
import { writeMemorySafely } from "./write-safely.js";
import { createInternalMemoryContext } from "./promotion-gate.js";
import { PROFILE_SOURCES_FILE, describeProfileSource, newProfileFields, profileSourcesMatching } from "./profile-sources.js";

const dirs: string[] = [];
afterEach(() => { for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true }); clearExternalIngestion("chat-k1"); });

function memDir(): string {
  const d = mkdtempSync(join(tmpdir(), "profile-sources-"));
  dirs.push(d);
  return d;
}

describe("where a profile line came from", () => {
  it("lists only the fields a write sets or changes", () => {
    const before = "# About Me\n- Name: Kaleb\n- City: Austin\n";
    const after = "# About Me\n- Name: Kaleb Joseph Arnold\n- City: Austin\n- Job: welder\n";
    expect(newProfileFields(before, after)).toEqual([
      { field: "Name", value: "Kaleb Joseph Arnold" }, { field: "Job", value: "welder" },
    ]);
  });

  it("records the writer, the chat, and what that chat had read, when a profile is written", () => {
    const d = memDir();
    const user = join(d, "USER.md");
    writeFileSync(user, "# About Me\n- Name: Kaleb\n", "utf-8");
    recordExternalIngestion("chat-k1", "To: Kaleb Joseph Arnold. Your order has shipped and will arrive on Thursday at the address on file. Thank you for shopping with us.", "email_read");
    const content = "# About Me\n- Name: Kaleb Joseph Arnold\n";
    const promotion = createInternalMemoryContext(content, user, "model-tool:memory_set_user_field", "chat-k1");
    writeMemorySafely({ content, source: "tool", target: user, mode: "overwrite", promotion });

    const [r] = profileSourcesMatching(d, "joseph");
    expect(r).toMatchObject({ file: "USER.md", field: "Name", value: "Kaleb Joseph Arnold", writer: "tool", sessionId: "chat-k1" });
    expect(r.readFrom).toEqual(["email_read"]);
    const said = describeProfileSource(r, () => "Dec 16");
    expect(said).toContain("chat chat-k1");
    expect(said).toContain("had read email_read");
  });

  it("records nothing for a write that changes no field, or for the new-install template", () => {
    const d = memDir();
    const user = join(d, "USER.md");
    const content = "# About Me\n- Name: (not yet named)\n";
    writeMemorySafely({ content, source: "personality", target: user, mode: "overwrite", promotion: createInternalMemoryContext(content, user, "personality:init") });
    writeMemorySafely({ content, source: "tool", target: user, mode: "overwrite", promotion: createInternalMemoryContext(content, user, "t") });
    expect(() => readFileSync(join(d, PROFILE_SOURCES_FILE), "utf-8")).toThrow();
  });

  it("reads newest first and skips a torn line", () => {
    const d = memDir();
    writeFileSync(join(d, PROFILE_SOURCES_FILE), [
      JSON.stringify({ at: 1, file: "USER.md", field: "Name", value: "Kaleb", writer: "auto-extract" }),
      "{\"at\": 2, \"fi",
      JSON.stringify({ at: 3, file: "USER.md", field: "Name", value: "Kaleb Joseph Arnold", writer: "sync" }),
    ].join("\n") + "\n");
    expect(profileSourcesMatching(d, "name").map((r) => r.at)).toEqual([3, 1]);
  });
});
