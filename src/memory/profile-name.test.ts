// auto-extract writes a heard name only when this says there is none, and the
// resolver treats the name it gives as the user. A loosely typed line is often a
// relative's, so without `firstTyped` only the exact `- Name:` line counts.
import { describe, expect, it } from "vitest";
import { establishedName } from "./profile-name.js";

describe("establishedName: only exact `- Name:` lines count by default", () => {
  it.each([
    ["", ""],
    ["# About Me\n\n- Name:\n- Location:\n", ""],
    ["- Name: (not yet named)\n- Emoji:\n", ""],
    ["- Name: (Not Yet Named)\n", ""],
    ["- Name: Peter\n- Location: McKinney\n", "Peter"],
    ["- Name:\tPeter  \r\n- Location:\r\n", "Peter"],
    ["- Name:\r\n- Location: McKinney\r\n", ""],
    ["- Name:\n- Name: Primal\n", "Primal"],
    ["- Name: Peter\n- Name: Jenny\n", "Peter"],
    // A relative's loosely typed line under a blank Name is not the user's.
    ["- Name:\n\n## Family\nName: Jenny\n", ""],
    ["- Name:\n\n## Family\n- name: Jenny\n", ""],
    ["- Name:\n\n## Family\n  - Name: Jenny\n", ""],
    ["- name: Peter\n\n## Family\n- Name: Jenny\n", "Jenny"],
    ["- name: Nova\n\n## Retired names\n- Name: Pinch\n", "Pinch"],
    ["- Name:\nPeter\n", ""],
    ["Name: Peter\n", ""],
    ["-  Name: Peter\n", ""],
    ["- **Name:** Peter\n- Full Name: Peter M\n", ""],
    // Only the template's placeholder is "no name" here.
    ["- Name: unknown\n", "unknown"],
    ["- Name: not yet named\n", "not yet named"],
    ["- Name: n/a\n", "n/a"],
    ["- Name: none\n", "none"],
    ["- Name: ---\n", "---"],
  ])("%j gives %j", (profile, name) => {
    expect(establishedName(profile)).toBe(name);
  });
});
