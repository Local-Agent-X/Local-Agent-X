import { afterAll, describe, expect, it } from "vitest";
import type { ChatCompletionMessageParam } from "openai/resources/chat/completions.js";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { readProbeFiles, withProbeShown } from "./probe-evidence.js";
import type { SkepticVerdict } from "./skeptic.js";

const PROBE = "npx vitest run .skeptic/empty-name.test.ts";
const broken: SkepticVerdict = { status: "broken", finding: "Breaks: ground 2\nAn empty name is saved.", ground: "ground 2" };

function ran(command: string, output: string, extra: Record<string, unknown> = {}): ChatCompletionMessageParam[] {
  return [
    { role: "assistant", content: null, tool_calls: [{ id: "p1", type: "function", function: { name: "bash", arguments: JSON.stringify({ command }) } }] },
    { role: "tool", tool_call_id: "p1", content: output, _status: "error", _metadata: { exit_code: 1 }, ...extra } as ChatCompletionMessageParam,
  ];
}

const dirs: string[] = [];
afterAll(() => { for (const d of dirs) rmSync(d, { recursive: true, force: true }); });

// A BROKEN verdict sent a chunk back on prose, and the builder never saw the probe.
describe("a skeptic's break, checked against its run", () => {
  it("is shown by the probe call in its run, and carries the command, its output and the probe files to the builder", () => {
    const v = withProbeShown(broken, PROBE, ran(PROBE, "FAIL empty-name.test.ts\nexpected 400, got 201"), [{ path: "empty-name.test.ts", content: "it('refuses an empty name')" }]);
    expect(v.status).toBe("broken");
    expect(v.ground).toBe("ground 2");
    expect(v.finding).toContain(`\`${PROBE}\` (exit 1)`);
    expect(v.finding).toContain("expected 400, got 201");
    expect(v.finding).toContain("--- empty-name.test.ts\nit('refuses an empty name')");
  });

  it("was not shown when no call ran its probe, or the call was refused", () => {
    expect(withProbeShown(broken, PROBE, ran("npm run lint", "ok"), []).status).toBe("not-run");
    expect(withProbeShown(broken, PROBE, ran(PROBE, "[blocked]", { _block: { reason: "refused" } }), []).status).toBe("not-run");
    expect(withProbeShown(broken, undefined, ran(PROBE, "x"), []).finding).toContain("nothing was shown");
  });

  it("is taken as given without the run, and a verdict that holds is never touched", () => {
    expect(withProbeShown(broken, PROBE, undefined, [])).toBe(broken);
    const holds: SkepticVerdict = { status: "holds", finding: "tried empty and long names" };
    expect(withProbeShown(holds, undefined, [], [])).toBe(holds);
  });

  it("reads the probe files the skeptic wrote, nested ones included, outside node_modules", () => {
    const dir = mkdtempSync(join(tmpdir(), "lax-probes-"));
    dirs.push(dir);
    mkdirSync(join(dir, "api"));
    mkdirSync(join(dir, "node_modules"));
    writeFileSync(join(dir, "api", "slots.test.ts"), "probe");
    writeFileSync(join(dir, "node_modules", "dep.js"), "dep");
    expect(readProbeFiles(dir)).toEqual([{ path: "api/slots.test.ts", content: "probe" }]);
    expect(readProbeFiles(join(dir, "missing"))).toEqual([]);
  });
});
