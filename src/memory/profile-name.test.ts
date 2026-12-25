// One rule says what name a profile gives, for every reader. There were two: the
// prompt took only the first Name line, blank or not, and missed a real one below
// it; the memory side took any `- Name:` line in the file, a relative's included.
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { buildContextBlock } from "./context.js";
import { readIdentityProfile } from "./identity-profile.js";
import { MemoryIndex } from "./index.js";
import { ensurePersonalityFiles, setUserScalarField } from "./personality.js";
import { establishedName } from "./profile-name.js";
import { profileText, userNameIn } from "./profile-text.js";
import { identityNamesFrom } from "../context/identity-names.js";

const CASES: Array<[what: string, profile: string, name: string]> = [
  ["an empty file", "", ""],
  ["the new install's USER.md", "# About Me\n\n<!-- Edit this file. -->\n\n- Name:\n- Location:\n\n## Family & People\n", ""],
  ["the new install's IDENTITY.md", "# Agent Identity\n\n- Name: (not yet named)\n- Emoji:\n", ""],
  ["a real name on the first line", "# About Me\n\n- Name: Peter\n- Location: McKinney\n", "Peter"],
  ["no title above the fields", "- Name: Peter\n- Location: McKinney\n", "Peter"],
  ["another field first", "# About Me\n- Location: McKinney\n- Name: Peter\n", "Peter"],
  ["Windows line endings", "# About Me\r\n\r\n- Name:\tPeter  \r\n- Location:\r\n", "Peter"],
  ["a blank line, then the real one", "# About Me\n- Name:\n- Name: Peter\n", "Peter"],
  ["a placeholder, then the real one", "# Agent Identity\n- Name: (not yet named)\n- Emoji:\n- Name: Nova\n", "Nova"],
  ["two real names", "# About Me\n- Name: Peter\n- Name: Jenny\n", "Peter"],
  ["a real name, then a placeholder", "# About Me\n- Name: Peter\n- Name: unknown\n", "Peter"],
  ["typed without the dash", "# About Me\nName: Peter\n", "Peter"],
  ["typed in lower case", "# About Me\n- name: Peter\n\n## Family\n- Name: Jenny\n", "Peter"],
  ["typed with odd spacing", "# About Me\n-  NAME:Peter\n", "Peter"],
  ["a Name under a later heading only", "# About Me\n- Location: McKinney\n\n## Family\n- Name: Jenny\n", ""],
  ["a relative's under a blank one", "# About Me\n- Name:\n\n## Family\n- Name: Jenny\n", ""],
  ["a relative's typed without the dash", "# About Me\n- Name:\n\n## Family\nName: Jenny\n", ""],
  ["a relative's under a deeper heading", "# About Me\n- Name:\n\n### Family\n- Name: Jenny\n", ""],
  ["a relative's under a second title", "# About Me\n- Name:\n\n# Family\n- Name: Jenny\n", ""],
  ["a relative's when the file has no title", "- Name:\n\n# Family\n- Name: Jenny\n", ""],
  ["a relative's, indented under their own bullet", "# About Me\n- Name:\n- Wife:\n  - Name: Jenny\n", ""],
  ["a retired name", "# Agent Identity\n- Name: (not yet named)\n\n## Retired names\n- Name: Pinch\n", ""],
  ["a commented-out name", "# About Me\n<!--\n- Name: Example\n-->\n- Name:\n", ""],
  ["the name on the line below", "# About Me\n- Name:\nPeter\n", ""],
  ["other fields that end in Name", "# About Me\n- Full Name: Peter M\n- Nickname: Pete\n- **Name:** Peter\n", ""],
  ...["(not yet named)", "(Not Yet Named)", "not yet named", "unknown", "( Unknown )", "n/a", "N/A", "none", "-", "---"]
    .map((v): [string, string, string] => [`the placeholder ${v}`, `# About Me\n- Name: ${v}\n`, ""]),
];

describe("establishedName: the first real Name line of the top block", () => {
  it.each(CASES)("%s", (_what, profile, name) => {
    expect(establishedName(profile)).toBe(name);
  });
});

describe("every reader of one file gives the same name", () => {
  let root: string;
  let memory: MemoryIndex;
  let dir: string;
  beforeAll(() => {
    root = mkdtempSync(join(tmpdir(), "profile-name-"));
    memory = new MemoryIndex(root, { minScore: -1 });
    dir = join(root, "memory");
  });
  afterAll(() => {
    memory.close();
    rmSync(root, { recursive: true, force: true });
  });

  const everyReader = async () => {
    const prompt = identityNamesFrom(await buildContextBlock(memory, { skipDailyLog: true }));
    const card = await readIdentityProfile(dir);
    return {
      memory: userNameIn(dir),
      promptUser: prompt.user ?? "",
      promptAgent: prompt.agent ?? "",
      cardUser: card.user.fields.find((f) => f.label === "Name")?.value ?? "",
      cardAgent: card.identity.name,
    };
  };
  const all = (name: string) => ({ memory: name, promptUser: name, promptAgent: name, cardUser: name, cardAgent: name });

  it.each([
    ...CASES,
    ["a corrected block appended whole", "# About Me\n- Name: Pierre\n\n## Family\n\n# About Me\n- Name: Peter\n", "Peter"] as const,
  ])("%s", async (_what, profile, name) => {
    writeFileSync(join(dir, "USER.md"), profile);
    writeFileSync(join(dir, "IDENTITY.md"), profile);
    expect(await everyReader()).toEqual(all(name));
  });

  it("the shipped profiles give no name, and one set on them is read by all", async () => {
    const files = ["USER.md", "IDENTITY.md"].map((f) => join(dir, f));
    for (const file of files) rmSync(file, { force: true });
    ensurePersonalityFiles(dir);
    expect(await everyReader()).toEqual(all(""));
    for (const file of files) writeFileSync(file, setUserScalarField(readFileSync(file, "utf-8"), "Name", "Nova"));
    expect(await everyReader()).toEqual(all("Nova"));
  });
});

describe("setting the Name writes the top block's line and no other", () => {
  it.each([
    ["a blank line", "# About Me\n- Name:\n- Location:\n", "# About Me\n- Name: Alex\n- Location:\n"],
    ["a line typed without the dash", "# About Me\nName: unknown\n", "# About Me\n- Name: Alex\n"],
    ["Windows line endings", "# About Me\r\n- Name:\r\n- Role: owner\r\n", "# About Me\r\n- Name: Alex\r\n- Role: owner\r\n"],
    ["a relative's line only", "# About Me\n- Role: owner\n\n## Family\n- Name: Jenny\n", "# About Me\n- Name: Alex\n- Role: owner\n\n## Family\n- Name: Jenny\n"],
    ["a title below a section", "## Family\n- Name: Jenny\n\n# Notes\n", "# About Me\n\n- Name: Alex\n\n## Family\n- Name: Jenny\n\n# Notes\n"],
    ["a commented-out line", "# About Me\n<!--\n- Name:\n-->\n- Name:\n", "# About Me\n<!--\n- Name:\n-->\n- Name: Alex\n"],
  ])("%s", (_what, before, after) => {
    const written = setUserScalarField(before, "Name", "Alex");
    expect(written).toBe(after);
    expect(establishedName(profileText(written))).toBe("Alex");
  });
});
