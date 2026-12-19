import { describe, expect, it } from "vitest";
import type { LearnedCandidate } from "../cognition/cross-session-learning/types.js";
import type { LearnedProtocolRecord } from "./learned-lifecycle.js";
import { renderReviewedProcedureSkill } from "./learned-review-drafting.js";
import { APP_PROCEDURE_BODY_MAX_CHARS, APP_PROCEDURES_MAX, selectAppProcedures, titleNamesApp } from "./learned-app-procedures.js";
import { parseSkillMd } from "./skill-md-parser.js";
import type { Protocol } from "./types.js";

const VERSION = "aaaaaaaa-aaaa-4aaa-aaaa-aaaaaaaaaaaa";

function candidate(id: string, name: string, state: LearnedCandidate["state"] = "active"): LearnedCandidate {
  return {
    id, state, confidence: 0.9,
    suggestion: { type: "shortcut", name, description: name, config: {} },
    evidence: { patternType: "workflow", description: name, occurrences: 3, lastSeen: 1, examples: [] },
    createdAt: 1, updatedAt: 1, transitions: [],
  };
}

function record(slug: string, state: LearnedProtocolRecord["state"] = "active"): LearnedProtocolRecord {
  return {
    schemaVersion: 1, slug, state,
    activeVersionId: state === "draft" ? null : VERSION,
    versions: [{ id: VERSION, sha256: "hash", createdAt: "2026-12-19", metadata: { candidateId: slug } }],
  };
}

/** The SKILL.md a review would write, read back the way the loader reads it. */
function learned(slug: string, app: string | undefined, body = "Press Ctrl+M, pick H.264, then Export."): Protocol {
  const md = renderReviewedProcedureSkill({ slug, name: "premiere_pro_export", description: "Export the open sequence from Premiere Pro", triggers: ["export this"], allowedTools: ["computer"], body, ...(app ? { app } : {}) });
  return parseSkillMd(md, { source: { type: "imported", origin: "managed", sourcePath: `/tmp/${slug}/SKILL.md` }, fallbackName: slug })!;
}

const SLUG = "learned-aaaaaaaaaaaaaaaaaaaa";
const SLUG2 = "learned-bbbbbbbbbbbbbbbbbbbb";

describe("titleNamesApp", () => {
  it("finds the app's name as whole words in its window title", () => {
    expect(titleNamesApp("Untitled sequence - Adobe Premiere Pro 2026", "Premiere Pro")).toBe(true);
    expect(titleNamesApp("Book1 - Excel", "excel")).toBe(true);
  });

  it("is not fooled by a part of a word or an empty name", () => {
    expect(titleNamesApp("Password manager - Chrome", "Word")).toBe(false);
    expect(titleNamesApp("anything", "  ")).toBe(false);
  });
});

describe("selectAppProcedures", () => {
  it("offers a kept procedure for the app in front, its body whole", () => {
    const found = selectAppProcedures("My cut - Premiere Pro", [candidate(SLUG, "premiere_pro_export")], [learned(SLUG, "Premiere Pro")], () => record(SLUG));
    expect(found).toEqual([{
      app: "Premiere Pro", name: "premiere_pro_export",
      description: "Export the open sequence from Premiere Pro",
      body: "# premiere_pro_export\n\nPress Ctrl+M, pick H.264, then Export.",
    }]);
  });

  it("offers nothing for another app, or for a procedure that names no app", () => {
    expect(selectAppProcedures("Book1 - Excel", [candidate(SLUG, "x")], [learned(SLUG, "Premiere Pro")], () => record(SLUG))).toEqual([]);
    expect(selectAppProcedures("My cut - Premiere Pro", [candidate(SLUG, "x")], [learned(SLUG, undefined)], () => record(SLUG))).toEqual([]);
  });

  it("never offers a draft, an archived or a tampered record", () => {
    const p = [learned(SLUG, "Premiere Pro")];
    expect(selectAppProcedures("x - Premiere Pro", [candidate(SLUG, "x", "candidate")], p, () => record(SLUG))).toEqual([]);
    expect(selectAppProcedures("x - Premiere Pro", [candidate(SLUG, "x")], p, () => record(SLUG, "draft"))).toEqual([]);
    expect(selectAppProcedures("x - Premiere Pro", [candidate(SLUG, "x")], p, () => { throw new Error("sha mismatch"); })).toEqual([]);
  });

  it("cuts a long body and stops at the cap", () => {
    const long = learned(SLUG, "Premiere Pro", "x".repeat(APP_PROCEDURE_BODY_MAX_CHARS + 100));
    const [first] = selectAppProcedures("x - Premiere Pro", [candidate(SLUG, "x")], [long], () => record(SLUG));
    expect(first.body.length).toBe(APP_PROCEDURE_BODY_MAX_CHARS + 1);
    expect(first.body.endsWith("…")).toBe(true);

    const slugs = Array.from({ length: APP_PROCEDURES_MAX + 2 }, (_, i) => `learned-${String(i).repeat(20).slice(0, 20)}`);
    const many = selectAppProcedures("x - Premiere Pro", slugs.map((s) => candidate(s, s)), slugs.map((s) => learned(s, "Premiere Pro")), (s) => record(s));
    expect(many).toHaveLength(APP_PROCEDURES_MAX);
  });

  it("two kept procedures for the same app both ride", () => {
    const found = selectAppProcedures("x - Premiere Pro",
      [candidate(SLUG, "premiere_pro_export"), candidate(SLUG2, "premiere_pro_titles")],
      [learned(SLUG, "Premiere Pro"), learned(SLUG2, "Premiere Pro")], (s) => record(s));
    expect(found.map((f) => f.name)).toEqual(["premiere_pro_export", "premiere_pro_titles"]);
  });
});
