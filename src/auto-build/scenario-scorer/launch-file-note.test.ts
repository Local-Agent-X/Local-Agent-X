import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { LAUNCH_SPEC_SHAPE, launchFileNote } from "./launch-spec.js";

const dirs: string[] = [];
const project = (launch?: string) => {
  const dir = mkdtempSync(join(tmpdir(), "launch-note-"));
  dirs.push(dir);
  if (launch !== undefined) writeFileSync(join(dir, ".lax-launch.json"), launch);
  return dir;
};
afterEach(() => { for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true }); });

// habit-tracker, 2026-12-15: a qwen worker never told the shape wrote
// {"url","port":7007,"serve","tier"}, and the judge could not start the app.
describe("what a builder is told of the launch file", () => {
  it("gives the shape when there is none yet", () => {
    const note = launchFileNote(project());
    expect(note).toContain(LAUNCH_SPEC_SHAPE);
    expect(note).toContain("There is none yet");
  });

  it("says why the one there cannot be used", () => {
    const note = launchFileNote(project(JSON.stringify({ url: "http://127.0.0.1:7007", port: 7007, serve: "npx vite" })));
    expect(note).toContain(LAUNCH_SPEC_SHAPE);
    expect(note).toContain("cannot be used");
  });

  it("names the start command of a good one", () => {
    const note = launchFileNote(project(JSON.stringify({ start: "npx vite --port 5177", ready_url: "http://127.0.0.1:5177/" })));
    expect(note).toContain("npx vite --port 5177");
    expect(note).toContain("http://127.0.0.1:5177/");
  });
});
