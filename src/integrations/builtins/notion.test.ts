/**
 * Notion setup names the pages, tabs and buttons Notion's developer portal has
 * now, and does not tell a member whose workspace lets them create connections
 * that they cannot.
 */
import { describe, expect, it } from "vitest";
import { notionIntegration } from "./notion.js";

describe("notionIntegration", () => {
  const steps = notionIntegration.authInstructions;

  it("walks the developer portal in order, by its current labels", () => {
    const labels = [
      "app.notion.com/developers/connections",
      "Developer connections",
      "New connection",
      "Authentication method",
      "Create connection",
      "Configuration",
      "Content access",
      "Edit access",
    ];
    const positions = labels.map((label) => steps.indexOf(label));
    for (const [i, label] of labels.entries()) expect(positions[i], label).toBeGreaterThanOrEqual(0);
    expect(positions).toEqual([...positions].sort((a, b) => a - b));
    expect(steps).toMatch(/Configuration tab, copy the API token/);
  });

  it("drops the names Notion retired", () => {
    expect(steps).not.toMatch(/my-integrations|New Integration|Integration Secret/i);
  });

  it("has the user pick the workspace before creating the connection", () => {
    const beforeCreating = steps.slice(0, steps.indexOf("New connection"));
    expect(beforeCreating).toMatch(/switch to the workspace/);
    expect(beforeCreating).toMatch(/can't be moved to another workspace/);
  });

  // Owners always can; on Business and Enterprise they can let members too.
  it("sends someone who can't create a connection to an owner, without saying only owners can", () => {
    expect(steps).toMatch(/If you can't create one, ask a Workspace Owner/);
    expect(steps).not.toMatch(/\bonly\b[^.\n]*\bowners?\b|\bowners?\b[^.\n]*\bonly\b|\b(must|need to|have to) be\b[^.\n]*\bowner/i);
  });
});
