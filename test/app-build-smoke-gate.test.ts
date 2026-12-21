/**
 * See-before-done smoke gate at the app_build done terminal — regression for
 * the maze-escape-3d class: an exception-free but semantically broken app
 * passed every static scan and shipped as APP_READY on the builder's own
 * attestation. The verify wrapper now observes the page running (headless
 * load → console errors / mount check) before letting "done" stand.
 *
 * The AppBuildVerifyAdapter is exercised with a stubbed inner adapter and a
 * stubbed gate runner — the wrapper's routing (fail→error terminal,
 * skipped→done + warning, pass→done) is the contract under test, not
 * Playwright. The real runner's env-degradation (missing chromium → skipped,
 * never a build failure) is covered by the launch-throw path in runAppSmokeGate.
 */
import { describe, it, expect, afterEach } from "vitest";
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import type { Adapter, AdapterReport, TurnInput } from "../src/canonical-loop/adapter-contract.js";
import {
  AppBuildVerifyAdapter,
  STRUCTURE_NOTE_MARKER,
  VERIFY_EVIDENCE_MARKER,
  SMOKE_NO_BROWSER_MARKER,
  type AppSmokeGateOutcome,
  type AppVisionJudge,
} from "../src/canonical-loop/adapters/app-build-verify-adapter.js";

const tempDirs: string[] = [];
function makeStaticAppDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "smoke-gate-test-"));
  tempDirs.push(dir);
  writeFileSync(join(dir, "index.html"), "<!doctype html><html><body><canvas width='960' height='640'></canvas></body></html>");
  return dir;
}
/** Drop real evidence PNG stubs so existsSync-gated image attachment fires. */
function seedScreenshots(appDir: string): { shot1: string; shot2: string } {
  const dir = join(appDir, ".lax-build");
  mkdirSync(dir, { recursive: true });
  const shot1 = join(dir, "smoke.png");
  const shot2 = join(dir, "smoke-2.png");
  writeFileSync(shot1, "png-bytes-1");
  writeFileSync(shot2, "png-bytes-2");
  return { shot1, shot2 };
}
function evidenceMessageFrom(reports: AdapterReport[]): { text: string; images?: Array<{ name: string; filePath: string }> } | null {
  const fin = reports.find((r): r is Extract<AdapterReport, { kind: "message_finalized" }> =>
    r.kind === "message_finalized" &&
    (r.message.content as { text?: string })?.text?.startsWith(VERIFY_EVIDENCE_MARKER) === true);
  if (!fin) return null;
  return fin.message.content as { text: string; images?: Array<{ name: string; filePath: string }> };
}
/** The durable "nothing ever opened this app" row, if the adapter emitted one. */
function noBrowserNoticeFrom(reports: AdapterReport[]): { role: string; text: string } | null {
  const fin = reports.find((r): r is Extract<AdapterReport, { kind: "message_finalized" }> =>
    r.kind === "message_finalized" &&
    (r.message.content as { text?: string })?.text?.startsWith(SMOKE_NO_BROWSER_MARKER) === true);
  if (!fin) return null;
  return { role: fin.message.role, text: (fin.message.content as { text: string }).text };
}
afterEach(() => {
  while (tempDirs.length > 0) {
    try { rmSync(tempDirs.pop()!, { recursive: true, force: true }); } catch { /* best-effort */ }
  }
});

const doneInner: Adapter = {
  name: "stub",
  version: "1.0.0",
  runTurn: async () => ({
    providerState: { adapterName: "stub", adapterVersion: "1.0.0", providerPayload: {} },
    terminalReason: "done" as const,
  }),
  abort: async () => { /* no-op */ },
};

/** A builder that finalizes its own assistant row the way every real adapter
 *  does (app-build-adapter, anthropic, codex, openai-compat, gemini-native) —
 *  the row carrying `APP_READY: <url>` and the build report. */
function buildingInner(finalText: string): Adapter {
  return {
    ...doneInner,
    runTurn: async (input, report) => {
      report({
        kind: "message_finalized",
        message: { messageId: `am-${input.opId}-0-build-done`, role: "assistant", content: { text: finalText } },
      });
      return {
        providerState: { adapterName: "stub", adapterVersion: "1.0.0", providerPayload: {} },
        terminalReason: "done" as const,
      };
    },
  };
}

/** What op_wait / op_status / phone-projection actually consume: the text of
 *  the op's LAST assistant row (extractFinalAssistantText walks newest-first).
 *  Reproduced here over the reports so the note is tested through the shape its
 *  real consumers see, not through the reports array's ordering. */
function finalAssistantTextFrom(reports: AdapterReport[]): string {
  const rows = reports.filter((r): r is Extract<AdapterReport, { kind: "message_finalized" }> =>
    r.kind === "message_finalized" && r.message.role === "assistant");
  const last = rows[rows.length - 1];
  return last ? String((last.message.content as { text?: string }).text ?? "") : "";
}

function turnInput(): TurnInput {
  return { opId: "op_smoke_test", turnIdx: 0, messages: [], tools: [] };
}

function collect(): { reports: AdapterReport[]; report: (r: AdapterReport) => void } {
  const reports: AdapterReport[] = [];
  return { reports, report: (r) => { reports.push(r); } };
}

async function runWith(outcome: AppSmokeGateOutcome, inner: Adapter = doneInner) {
  const appDir = makeStaticAppDir();
  const gateCalls: Array<{ appDir: string; url?: string; mode: string }> = [];
  const adapter = new AppBuildVerifyAdapter(inner, appDir, undefined, async (spec) => {
    gateCalls.push(spec);
    return outcome;
  });
  const { reports, report } = collect();
  const result = await adapter.runTurn(turnInput(), report);
  return { result, reports, gateCalls, appDir };
}

describe("AppBuildVerifyAdapter — structure gate", () => {
  it("a project carrying the kit must pass its own structure check before anything is smoked", async () => {
    const appDir = makeStaticAppDir();
    let smoked = false;
    const adapter = new AppBuildVerifyAdapter(doneInner, appDir, undefined, async () => { smoked = true; return { verdict: "pass" }; }, {
      structureGate: async () => ({ kind: "failed", detail: "src/big.ts: 460 code lines (cap 400)" }),
    });
    const { reports, report } = collect();
    const result = await adapter.runTurn(turnInput(), report);
    expect(result.terminalReason).toBe("error");
    expect(smoked).toBe(false);
    const err = reports.find((r) => r.kind === "error") as Extract<AdapterReport, { kind: "error" }>;
    expect(err.code).toBe("structure_check_failed");
    expect(err.message).toContain("src/big.ts: 460 code lines");
    expect(evidenceMessageFrom(reports)?.text).toContain("src/big.ts");
  });

  it("a passing check's size note becomes a durable row for the next build, and the build still passes", async () => {
    const appDir = makeStaticAppDir();
    const note = "The structure check passed, but these are nearing the size cap: src/a.ts: 330 code lines (cap 400).";
    const adapter = new AppBuildVerifyAdapter(doneInner, appDir, undefined, async () => ({ verdict: "pass" }), {
      structureGate: async () => ({ kind: "passed", note }),
    });
    const { reports, report } = collect();
    expect((await adapter.runTurn(turnInput(), report)).terminalReason).toBe("done");
    const rows = reports.filter((r): r is Extract<AdapterReport, { kind: "message_finalized" }> => r.kind === "message_finalized");
    const noteRow = rows.find((r) => r.message.role === "user" && JSON.stringify(r.message.content).includes(STRUCTURE_NOTE_MARKER));
    expect(noteRow).toBeDefined();
    expect(JSON.stringify(noteRow!.message.content)).toContain("src/a.ts: 330 code lines (cap 400)");
    expect(rows.filter((r) => r.message.role === "assistant").every((r) => !JSON.stringify(r.message.content).includes(STRUCTURE_NOTE_MARKER))).toBe(true);
  });

  it("a project without the kit is never held to it", async () => {
    const appDir = makeStaticAppDir();
    const adapter = new AppBuildVerifyAdapter(doneInner, appDir, undefined, async () => ({ verdict: "pass" }), {
      structureGate: async () => ({ kind: "skipped" }),
    });
    const { report } = collect();
    expect((await adapter.runTurn(turnInput(), report)).terminalReason).toBe("done");
  });

  // A creator the harness does not run (Next, Nuxt, …) needs an empty dir, so
  // the kit is adopted at the first done-claim: only for a NEW build of a
  // project-shaped tier. An update, the single-page tier and an op of unknown
  // intent (persisted before the field) are never retrofitted.
  it.each([
    ["new frontend-spa build", { newBuild: true, tier: "frontend-spa" }, { projectName: "" }],
    ["new full-stack build", { newBuild: true, tier: "full-stack" }, { projectName: "" }],
    ["new build, tier unknown", { newBuild: true, tier: undefined }, { projectName: "" }],
    ["new quick-html build", { newBuild: true, tier: "quick-html" }, undefined],
    ["update", { newBuild: false, tier: "frontend-spa" }, undefined],
    ["intent unknown", { newBuild: undefined, tier: "frontend-spa" }, undefined],
  ] as const)("hands the structure gate the kit adoption only for a new project-shaped build: %s", async (_name, build, adopt) => {
    const appDir = makeStaticAppDir();
    const seen: unknown[] = [];
    const adapter = new AppBuildVerifyAdapter(doneInner, appDir, build.tier, async () => ({ verdict: "pass" }), {
      newBuild: build.newBuild,
      structureGate: async (_dir, _opId, opts) => { seen.push(opts?.adoptKit); return { kind: "skipped" }; },
    });
    await adapter.runTurn(turnInput(), collect().report);
    expect(seen).toEqual([adopt ? { projectName: basename(appDir) } : undefined]);
  });
});

describe("AppBuildVerifyAdapter — see-before-done smoke gate", () => {
  it("a failed smoke converts the builder's done into an error terminal — attestation doesn't ship [regression]", async () => {
    const { result, reports, gateCalls, appDir } = await runWith({
      verdict: "fail",
      detail: "page renders NOTHING — no canvas painted",
    });
    expect(gateCalls).toEqual([{ appDir, url: undefined, mode: "strict" }]);
    expect(result.terminalReason).toBe("error");
    const err = reports.find(r => r.kind === "error");
    expect(err).toMatchObject({ code: "app_smoke_failed" });
    expect((err as { message: string }).message).toContain("renders NOTHING");
  });

  it("a skipped smoke (no chromium on this machine) keeps done and surfaces a warning — env problems never fail builds", async () => {
    const { result, reports } = await runWith({ verdict: "skipped", detail: "headless smoke unavailable: no browser" });
    expect(result.terminalReason).toBe("done");
    const chunk = reports.find(r => r.kind === "stream_chunk");
    expect(chunk && (chunk as { body: { delta: string } }).body.delta).toContain("smoke gate skipped");
  });

  // The build PASSES on a browserless machine (decided product call) — but the
  // user must be able to read, AFTER the fact, that nothing ever opened their
  // app. A stream_chunk dies with the live bubble; the durable channel is the
  // committed assistant row extractFinalAssistantText reads.
  const NO_BROWSER_DETAIL =
    "no headless browser on this machine — Playwright is installed, but its bundled chromium was never " +
    "downloaded. The launch failed with: browserType.launch: Executable doesn't exist. " +
    "Fix: npm install playwright && npx playwright install chromium";

  it("a no-browser skip still passes AND leaves a durable note naming the condition and the fix [regression]", async () => {
    const { result, reports } = await runWith({
      verdict: "skipped", skipKind: "no-browser", detail: NO_BROWSER_DETAIL,
    });
    expect(result.terminalReason).toBe("done");
    const note = noBrowserNoticeFrom(reports);
    expect(note).not.toBeNull();
    expect(note!.role).toBe("assistant");
    expect(note!.text).toContain("never actually opened");
    expect(note!.text).toContain("npx playwright install chromium");
  });

  // FIX 4/5: a partial `playwright install` leaves the executable path on disk
  // but the binary truncated — the probe says "available" and the launch throws
  // anyway. That used to fall through to an unclassified, un-noted skip: the
  // build shipped unverified in total silence, the exact outcome this gate
  // exists to end. It is now classified and noted like any other dead browser.
  it("a launch that fails while the browser LOOKS installed is noted too — corrupt binaries are not silent [regression]", async () => {
    const { result, reports } = await runWith({
      verdict: "skipped",
      skipKind: "browser-launch-failed",
      detail: "the headless browser would not launch on this machine even though Playwright reports its chromium " +
        "binary is present — the launch failed with: spawn ENOEXEC. An interrupted or partial browser install is " +
        "the usual cause; re-run: npm install playwright && npx playwright install chromium",
    });
    expect(result.terminalReason).toBe("done");
    const note = noBrowserNoticeFrom(reports);
    expect(note).not.toBeNull();
    // The REAL launch error survives into the durable row — not replaced by a
    // generic "no headless browser" with a possibly-wrong remedy.
    expect(note!.text).toContain("spawn ENOEXEC");
  });

  it("a skip that is NOT about the browser leaves no durable note — the note only speaks to what it knows", async () => {
    const { result, reports } = await runWith({
      verdict: "skipped",
      detail: "headless smoke unavailable: Target page, context or browser has been closed",
    });
    expect(result.terminalReason).toBe("done");
    expect(noBrowserNoticeFrom(reports)).toBeNull();
  });

  // FIX 1: the note is the LAST assistant row, so extractFinalAssistantText
  // returns it — and op_wait (src/ops/tools/op-wait.ts:42), op_status
  // (op-status.ts:130) and phone-projection.ts:217 have no appUrl field of
  // their own. A warning-only note handed a delegating agent a complaint in
  // place of the app and lost the URL outright. extractAppReadyUrl reads only
  // the newest assistant row and gives up on a miss, so it lost it too.
  it("the note carries the build's APP_READY url and report forward — op_wait-shaped consumers still get the app [regression]", async () => {
    const builderText = "Built the maze app: canvas renderer, 3 levels.\n\nAPP_READY: http://127.0.0.1:7007/apps/maze/";
    const { reports } = await runWith(
      { verdict: "skipped", skipKind: "no-browser", detail: NO_BROWSER_DETAIL },
      buildingInner(builderText),
    );
    // What op_wait/op_status/phone read: the op's final assistant text.
    const finalText = finalAssistantTextFrom(reports);
    expect(finalText).toContain(SMOKE_NO_BROWSER_MARKER);          // the warning is still there
    expect(finalText).toContain("canvas renderer, 3 levels");      // …and so is the build's report
    // Exactly the shape extractAppReadyUrl (session-bridge-extractors.ts:110)
    // matches: /APP_READY:\s*(\S+)/ over the NEWEST assistant row.
    expect(finalText.match(/APP_READY:\s*(\S+)/)?.[1]).toBe("http://127.0.0.1:7007/apps/maze/");
  });

  // The quoted build report is capped, and op_wait/op_status truncate on top of
  // that — so quoting alone does NOT preserve the URL. The note restates
  // APP_READY on its own line, above the quote, which is the only reason a
  // chatty builder's URL survives.
  it("a long build report cannot bury the URL — the marker is restated above the quote [regression]", async () => {
    const chatter = "Wrote the renderer, wired the HUD, tuned the physics, added three levels. ".repeat(20);
    const { reports } = await runWith(
      { verdict: "skipped", skipKind: "no-browser", detail: NO_BROWSER_DETAIL },
      buildingInner(`${chatter}\n\nAPP_READY: http://127.0.0.1:7007/apps/maze/`),
    );
    const finalText = finalAssistantTextFrom(reports);
    expect(finalText.match(/APP_READY:\s*(\S+)/)?.[1]).toBe("http://127.0.0.1:7007/apps/maze/");
    // …and it survives the consumers' own truncation (op_status takes 1500).
    expect(finalText.slice(0, 1500)).toContain("APP_READY: http://127.0.0.1:7007/apps/maze/");
  });

  it("no builder text to carry → the note still stands on its own", async () => {
    const { reports } = await runWith({ verdict: "skipped", skipKind: "no-browser", detail: NO_BROWSER_DETAIL });
    const finalText = finalAssistantTextFrom(reports);
    expect(finalText).toContain(SMOKE_NO_BROWSER_MARKER);
    expect(finalText).not.toContain("APP_READY:");
  });

  it("a browser WAS available (passing smoke) → no durable note at all", async () => {
    const { result, reports } = await runWith({ verdict: "pass", screenshotPath: "/x/.lax-build/smoke.png" });
    expect(result.terminalReason).toBe("done");
    expect(noBrowserNoticeFrom(reports)).toBeNull();
  });

  it("a passing smoke keeps done and reports the render evidence", async () => {
    const { result, reports } = await runWith({ verdict: "pass", screenshotPath: "/x/.lax-build/smoke.png" });
    expect(result.terminalReason).toBe("done");
    const chunk = reports.find(r => r.kind === "stream_chunk");
    expect(chunk && (chunk as { body: { delta: string } }).body.delta).toContain("smoke passed");
  });

  it("a failed smoke ALSO emits a marker evidence user-message carrying the screenshots [regression]", async () => {
    const appDir = makeStaticAppDir();
    const { shot1, shot2 } = seedScreenshots(appDir);
    const adapter = new AppBuildVerifyAdapter(doneInner, appDir, undefined, async (): Promise<AppSmokeGateOutcome> => ({
      verdict: "fail",
      detail: "clicking its primary action threw 3 console error(s)",
      screenshotPath: shot1,
      interactionScreenshotPath: shot2,
    }));
    const { reports, report } = collect();
    const result = await adapter.runTurn(turnInput(), report);
    expect(result.terminalReason).toBe("error");
    const evidence = evidenceMessageFrom(reports);
    expect(evidence).not.toBeNull();
    expect(evidence!.text).toContain("primary action threw 3 console error(s)");
    expect(evidence!.images?.map(i => i.filePath)).toEqual([shot1, shot2]);
  });

  it("an error terminal from the inner adapter passes through without running the gate", async () => {
    const errorInner: Adapter = {
      ...doneInner,
      runTurn: async () => ({
        providerState: { adapterName: "stub", adapterVersion: "1.0.0", providerPayload: {} },
        terminalReason: "error" as const,
      }),
    };
    let gateRan = false;
    const adapter = new AppBuildVerifyAdapter(errorInner, makeStaticAppDir(), undefined, async () => {
      gateRan = true;
      return { verdict: "pass" };
    });
    const { report } = collect();
    const result = await adapter.runTurn(turnInput(), report);
    expect(result.terminalReason).toBe("error");
    expect(gateRan).toBe(false);
  });
});

describe("AppBuildVerifyAdapter — vision judge tier", () => {
  function judgedAdapter(judge: AppVisionJudge, brief = "a 3D maze escape game") {
    const appDir = makeStaticAppDir();
    const { shot1, shot2 } = seedScreenshots(appDir);
    const adapter = new AppBuildVerifyAdapter(
      doneInner, appDir, undefined,
      async () => ({ verdict: "pass", screenshotPath: shot1, interactionScreenshotPath: shot2 }),
      { brief, judge },
    );
    return { adapter, shot1, shot2 };
  }

  // A taste verdict is not a broken build. Everything deterministic already
  // passed — compiled, served, mounted, threw nothing, survived its primary
  // action — and failing here reported a working app exactly like a crash: a
  // landing page the user was about to keep came back "failed" because a judge
  // scored its looks (2026-09-16). Note the sibling test below: a MISSING judge
  // never failed a build. A dissatisfied one used to. These now agree.
  it("a judge rejection keeps the build and reports the concern with screenshot evidence", async () => {
    const { adapter, shot1, shot2 } = judgedAdapter(async () => ({ ok: false, reason: "black screen after Start — nothing resembling a maze" }));
    const { reports, report } = collect();
    const result = await adapter.runTurn(turnInput(), report);
    expect(result.terminalReason).toBe("done");
    expect(reports.find(r => r.kind === "error"), "a design opinion must not be reported as a build error").toBeUndefined();

    // The evidence a repolish pass needs: the reason and both screenshots.
    const evidence = evidenceMessageFrom(reports);
    expect(evidence!.text).toContain("black screen after Start");
    expect(evidence!.images?.map(i => i.filePath)).toEqual([shot1, shot2]);

    // And the deliverable survives: the durable note restates APP_READY so a
    // waiting parent / the phone card gets the app, not a complaint about it.
    const note = reports.find(r => r.kind === "message_finalized"
      && r.message.role === "assistant"
      && String((r.message.content as { text?: string }).text ?? "").includes("NOT VERIFIED —"));
    expect(note, "the build stands, so its note must carry the deliverable").toBeDefined();
  });

  it("judge sees BOTH screenshots and the brief", async () => {
    const calls: Array<{ paths: string[]; brief: string }> = [];
    const { adapter, shot1, shot2 } = judgedAdapter(async (paths, brief) => {
      calls.push({ paths, brief });
      return { ok: true, reason: "looks like a maze" };
    });
    const { report } = collect();
    const result = await adapter.runTurn(turnInput(), report);
    expect(result.terminalReason).toBe("done");
    expect(calls).toEqual([{ paths: [shot1, shot2], brief: "a 3D maze escape game" }]);
  });

  it("no verdict available (null) keeps done — a lost free check never fails a build", async () => {
    const { adapter } = judgedAdapter(async () => null);
    const { reports, report } = collect();
    const result = await adapter.runTurn(turnInput(), report);
    expect(result.terminalReason).toBe("done");
    const chunks = reports.filter(r => r.kind === "stream_chunk").map(r => (r as { body: { delta: string } }).body.delta).join("");
    expect(chunks).toContain("vision judge unavailable");
  });

  it("no brief → judge never runs (it can't answer 'what was asked' without the ask)", async () => {
    let judgeRan = false;
    const { adapter } = judgedAdapter(async () => { judgeRan = true; return { ok: false, reason: "x" }; }, "");
    const { report } = collect();
    const result = await adapter.runTurn(turnInput(), report);
    expect(result.terminalReason).toBe("done");
    expect(judgeRan).toBe(false);
  });

  it("hard-signal console chatter (judgeNotes) rides into the judge's brief", async () => {
    const appDir = makeStaticAppDir();
    const { shot1 } = seedScreenshots(appDir);
    const briefs: string[] = [];
    const adapter = new AppBuildVerifyAdapter(
      doneInner, appDir, undefined,
      async () => ({ verdict: "pass" as const, screenshotPath: shot1, judgeNotes: "The page logged 2 console error(s)" }),
      { brief: "a maze game", judge: async (_paths, brief) => { briefs.push(brief); return { ok: true, reason: "fine" }; } },
    );
    const { report } = collect();
    await adapter.runTurn(turnInput(), report);
    expect(briefs[0]).toContain("a maze game");
    expect(briefs[0]).toContain("The page logged 2 console error(s)");
  });
});

describe("AppBuildVerifyAdapter — framework tiers smoke the LIVE dev server", () => {
  function makeViteAppDir(): string {
    const dir = mkdtempSync(join(tmpdir(), "smoke-gate-vite-"));
    tempDirs.push(dir);
    writeFileSync(join(dir, "package.json"), JSON.stringify({ name: "x", devDependencies: { vite: "^5" } }));
    writeFileSync(join(dir, "vite.config.js"), "export default {}");
    return dir;
  }

  it("a detected framework build smokes its dev-server URL in hard-signals mode [regression: used to skip the smoke tier]", async () => {
    const appDir = makeViteAppDir();
    const gateCalls: Array<{ appDir: string; url?: string; mode: string }> = [];
    const adapter = new AppBuildVerifyAdapter(
      doneInner, appDir, undefined,
      async (spec) => { gateCalls.push(spec); return { verdict: "pass" as const }; },
      { urlResolver: async (appName) => `http://127.0.0.1:7007/apps/${appName}/` },
    );
    const { report } = collect();
    const result = await adapter.runTurn(turnInput(), report);
    expect(result.terminalReason).toBe("done");
    expect(gateCalls).toEqual([{
      appDir,
      url: `http://127.0.0.1:7007/apps/${appDir.split(/[\\/]/).pop()}/`,
      mode: "hard-signals",
    }]);
  });

  // The throwaway origin serves only the app's files, so a static page calling
  // its registered backend 404'd every call and a working app failed (the Home
  // Remote, 2026-11-16). It is smoked at its live URL, still strict.
  it("a static page with a registered backend is smoked strict at its live URL", async () => {
    const appDir = makeStaticAppDir();
    const gateCalls: Array<{ appDir: string; url?: string; mode: string }> = [];
    const adapter = new AppBuildVerifyAdapter(
      doneInner, appDir, undefined,
      async (spec) => { gateCalls.push(spec); return { verdict: "pass" as const }; },
      { backendUrlResolver: async (appName) => `http://127.0.0.1:7007/apps/${appName}/` },
    );
    const result = await adapter.runTurn(turnInput(), collect().report);
    expect(result.terminalReason).toBe("done");
    expect(gateCalls).toEqual([{ appDir, url: `http://127.0.0.1:7007/apps/${basename(appDir)}/`, mode: "strict" }]);
  });

  it("a static page with no backend keeps the throwaway origin", async () => {
    const appDir = makeStaticAppDir();
    const gateCalls: Array<{ url?: string; mode: string }> = [];
    const adapter = new AppBuildVerifyAdapter(
      doneInner, appDir, undefined,
      async (spec) => { gateCalls.push(spec); return { verdict: "pass" as const }; },
      { backendUrlResolver: async () => null },
    );
    await adapter.runTurn(turnInput(), collect().report);
    expect(gateCalls[0]).toMatchObject({ mode: "strict" });
    expect(gateCalls[0].url).toBeUndefined();
  });

  it("frontend-spa tier with a REAL scaffold smokes the dev server (the faked-check still fires first on fakes)", async () => {
    const appDir = makeViteAppDir();
    const gateCalls: Array<{ mode: string; url?: string }> = [];
    const adapter = new AppBuildVerifyAdapter(
      doneInner, appDir, "frontend-spa",
      async (spec) => { gateCalls.push({ mode: spec.mode, url: spec.url }); return { verdict: "pass" as const }; },
      { urlResolver: async () => "http://127.0.0.1:7007/apps/x/" },
    );
    const { report } = collect();
    const result = await adapter.runTurn(turnInput(), report);
    expect(result.terminalReason).toBe("done");
    expect(gateCalls).toEqual([{ mode: "hard-signals", url: "http://127.0.0.1:7007/apps/x/" }]);
  });

  // The in-canonical path never registers a dev server (only CliBuildAdapter
  // does), so a framework build there arrives with no record. The gate must NOT
  // skip — that's how the black page shipped. It registers the
  // detected framework's server and smokes the live URL.
  it("no dev-server record → registers the framework's server and smokes it, never skips", async () => {
    const appDir = makeViteAppDir();
    const gateCalls: Array<{ url?: string; mode: string }> = [];
    const registered: Array<{ appId: string; kind?: string }> = [];
    const adapter = new AppBuildVerifyAdapter(
      doneInner, appDir, undefined,
      async (spec) => { gateCalls.push({ url: spec.url, mode: spec.mode }); return { verdict: "pass" as const }; },
      {
        urlResolver: async () => null,
        finalizeDeps: {
          registerDevServer: (input) => { registered.push({ appId: input.appId, kind: input.kind }); return { ok: true, connector: "dev-x", sessionId: "s1", port: input.port, cwd: input.cwd ?? appDir, restarted: false, kind: "frontend", keepRunning: false }; },
          listDevServerRecords: () => [],
          portBound: () => false,
        },
      },
    );
    const { report } = collect();
    const result = await adapter.runTurn(turnInput(), report);
    const name = appDir.split(/[\\/]/).pop();
    expect(result.terminalReason).toBe("done");
    expect(registered).toEqual([{ appId: name, kind: "frontend" }]);
    expect(gateCalls).toEqual([{ url: `http://127.0.0.1:7007/apps/${name}/`, mode: "hard-signals" }]);
  });

  // No record AND registration can't produce a servable URL → the build has
  // nothing live at /apps/<id>/ and renders blank. That's a FAIL, not a silent
  // pass — the exact hole the in-canonical black-page build fell through.
  it("no dev-server record and registration fails → flips done to error, never a silent pass", async () => {
    const appDir = makeViteAppDir();
    let gateRan = false;
    const adapter = new AppBuildVerifyAdapter(
      doneInner, appDir, undefined,
      async () => { gateRan = true; return { verdict: "pass" as const }; },
      {
        urlResolver: async () => null,
        finalizeDeps: {
          registerDevServer: () => ({ ok: false, error: "port bind failed" }),
          listDevServerRecords: () => [],
          portBound: () => false,
        },
      },
    );
    const { reports, report } = collect();
    const result = await adapter.runTurn(turnInput(), report);
    expect(result.terminalReason).toBe("error");
    expect(gateRan).toBe(false);
    const err = reports.find(r => r.kind === "error");
    // Distinct from the smoke's own failure code — "nothing to serve" and
    // "served and broke" must be tellable apart by the caller.
    expect(err).toMatchObject({ code: "app_no_servable_target" });
    expect((err as { message: string }).message).toContain("no servable dev server");
  });

  // A Next app carrying a serving vite.config is the hybrid: one
  // config is dead and the page is blank. The gate rejects it BEFORE smoking.
  it("a two-framework hybrid (Next + serving vite.config) flips done to error, never smokes", async () => {
    const appDir = mkdtempSync(join(tmpdir(), "smoke-gate-hybrid-"));
    tempDirs.push(appDir);
    writeFileSync(join(appDir, "package.json"), JSON.stringify({ dependencies: { next: "latest", vite: "latest" } }));
    writeFileSync(join(appDir, "next.config.js"), "export default { basePath: '/apps/x' };");
    writeFileSync(join(appDir, "vite.config.js"), "export default { base: '/apps/x/', server: { port: 5178 } };");
    let gateRan = false;
    const adapter = new AppBuildVerifyAdapter(
      doneInner, appDir, "frontend-spa",
      async () => { gateRan = true; return { verdict: "pass" as const }; },
      { urlResolver: async () => "http://127.0.0.1:7007/apps/x/" },
    );
    const { reports, report } = collect();
    const result = await adapter.runTurn(turnInput(), report);
    expect(result.terminalReason).toBe("error");
    expect(gateRan).toBe(false);
    const err = reports.find(r => r.kind === "error");
    expect(err).toMatchObject({ code: "framework_hybrid" });
    expect((err as { message: string }).message).toContain("Pick exactly one framework");
  });

  it("a smoke failure and a no-servable-target failure carry DIFFERENT codes", async () => {
    // Same tier, same "the build didn't work" outcome — but one had nothing to
    // serve and the other served and broke. Asserted together so the two can
    // never quietly collapse back into one code.
    const brokeAdapter = new AppBuildVerifyAdapter(
      doneInner, makeViteAppDir(), undefined,
      async () => ({ verdict: "fail" as const, detail: "root never mounted" }),
      { urlResolver: async () => "http://127.0.0.1:7007/apps/x/" },
    );
    const broke = collect();
    await brokeAdapter.runTurn(turnInput(), broke.report);
    const nothingAdapter = new AppBuildVerifyAdapter(
      doneInner, makeViteAppDir(), undefined,
      async () => ({ verdict: "pass" as const }),
      {
        urlResolver: async () => null,
        finalizeDeps: {
          registerDevServer: () => ({ ok: false, error: "port bind failed" }),
          listDevServerRecords: () => [],
          portBound: () => false,
        },
      },
    );
    const nothing = collect();
    await nothingAdapter.runTurn(turnInput(), nothing.report);
    const codeOf = (rs: AdapterReport[]) => (rs.find(r => r.kind === "error") as { code: string }).code;
    expect(codeOf(broke.reports)).toBe("app_smoke_failed");
    expect(codeOf(nothing.reports)).toBe("app_no_servable_target");
  });

  // A bind failure on the build box is a verdict about the MACHINE. Reported
  // under app_smoke_failed it is indistinguishable from a broken app, and the
  // only thing saying otherwise is English inside the message. Third code, same
  // precedent as app_no_servable_target.
  it("an ENVIRONMENT failure carries its own code, not the broken-app one [regression]", async () => {
    const { result, reports } = await runWith({
      verdict: "fail",
      failureKind: "environment",
      detail: "The smoke gate could not start its local origin, so this build was NOT verified: EADDRINUSE",
    });
    expect(result.terminalReason).toBe("error");
    const err = reports.find(r => r.kind === "error") as { code: string; retryable: boolean };
    expect(err.code).toBe("app_smoke_environment_failed");
    expect(err.code).not.toBe("app_smoke_failed");
    // Not retryable: a retryable report only re-drives a turn in which nothing
    // happened, and this one has already streamed and finalized evidence.
    expect(err.retryable).toBe(false);
  });

  it("a plain smoke failure still carries the broken-app code — the two never collapse", async () => {
    const { reports } = await runWith({ verdict: "fail", detail: "root never mounted" });
    expect((reports.find(r => r.kind === "error") as { code: string }).code).toBe("app_smoke_failed");
  });

  it("a dev-server smoke failure flips done to error with evidence, same as static", async () => {
    const appDir = makeViteAppDir();
    const adapter = new AppBuildVerifyAdapter(
      doneInner, appDir, undefined,
      async () => ({ verdict: "fail" as const, detail: "dev server never became ready at http://127.0.0.1:7007/apps/x/ (last: HTTP 503)" }),
      { urlResolver: async () => "http://127.0.0.1:7007/apps/x/" },
    );
    const { reports, report } = collect();
    const result = await adapter.runTurn(turnInput(), report);
    expect(result.terminalReason).toBe("error");
    const err = reports.find(r => r.kind === "error");
    expect(err).toMatchObject({ code: "app_smoke_failed" });
    expect((err as { message: string }).message).toContain("never became ready");
  });
});

// All three static scans block, and each reports under its OWN code with its
// OWN message. They used to be joined into a single error whose code was just
// the first scan that matched, so a caller reading `blocked_external_fetch`
// could be handed startup-error text — and a reader of the message could not
// tell which defect had actually set the code.
describe("AppBuildVerifyAdapter — static scans report separately", () => {
  function appDirWith(html: string, extra?: Record<string, string>): string {
    const dir = mkdtempSync(join(tmpdir(), "verify-split-"));
    tempDirs.push(dir);
    writeFileSync(join(dir, "index.html"), html);
    for (const [name, body] of Object.entries(extra ?? {})) writeFileSync(join(dir, name), body);
    return dir;
  }
  const passingSmoke = async () => ({ verdict: "pass" as const });

  it("a raw cross-origin fetch fails under its own code and its own message", async () => {
    const appDir = appDirWith(
      `<!doctype html><html><body><canvas width='960' height='640'></canvas>` +
      `<script>fetch("https://api.example.com/data").then(r => r.json());</script></body></html>`);
    let smokeRan = false;
    const adapter = new AppBuildVerifyAdapter(doneInner, appDir, undefined, async () => {
      smokeRan = true; return { verdict: "pass" as const };
    });
    const { reports, report } = collect();
    const result = await adapter.runTurn(turnInput(), report);
    expect(result.terminalReason).toBe("error");
    expect(smokeRan).toBe(false);
    const err = reports.find(r => r.kind === "error") as { code: string; message: string };
    expect(err.code).toBe("blocked_external_fetch");
    expect(err.message).toContain("api.example.com");
  });

  it("an unverified native-parity claim fails under its own code and its own message", async () => {
    const appDir = appDirWith(
      `<!doctype html><html><body><div id='root'>output</div>` +
      `<script>/* the preview exactly matches the real program's output */</script></body></html>`,
      { "main.c": "#include <stdio.h>\nint main(){ printf(\"hi\"); return 0; }\n" });
    const adapter = new AppBuildVerifyAdapter(doneInner, appDir, undefined, passingSmoke);
    const { reports, report } = collect();
    const result = await adapter.runTurn(turnInput(), report);
    expect(result.terminalReason).toBe("error");
    const err = reports.find(r => r.kind === "error") as { code: string; message: string };
    expect(err.code).toBe("unverified_native_parity");
    expect(err.message).toContain("index.html");
  });

  it("a startup error blocks before the smoke runs", async () => {
    const appDir = appDirWith(`<!doctype html><html><body><script src="missing.js"></script></body></html>`);
    let smokeRan = false;
    const adapter = new AppBuildVerifyAdapter(doneInner, appDir, undefined, async () => {
      smokeRan = true; return { verdict: "pass" as const };
    });
    const { reports, report } = collect();
    const result = await adapter.runTurn(turnInput(), report);
    expect(result.terminalReason).toBe("error");
    expect(smokeRan).toBe(false);
    expect(reports.find(r => r.kind === "error")).toMatchObject({ code: "app_startup_error" });
  });

  it("a startup error reports ONLY its own text — it no longer swallows the other scans' messages", async () => {
    const appDir = appDirWith(
      `<!doctype html><html><body><script src="missing.js"></script>` +
      `<script>fetch("https://api.example.com/data");</script></body></html>`);
    const adapter = new AppBuildVerifyAdapter(doneInner, appDir, undefined, passingSmoke);
    const { reports, report } = collect();
    await adapter.runTurn(turnInput(), report);
    const errs = reports.filter(r => r.kind === "error") as Array<{ code: string; message: string }>;
    expect(errs.map(e => e.code)).toEqual(["app_startup_error"]);
    expect(errs[0].message).not.toContain("api.example.com");
  });
});
