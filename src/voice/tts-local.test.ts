// What the fallback voices are handed, and what comes back with it: a draft
// read aloud for a yes must not lose an amount or a name (2026-12-28).
import { existsSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { beforeEach, describe, expect, it, vi } from "vitest";

process.env.LAX_DATA_DIR = mkdtempSync(join(tmpdir(), "lax-tts-local-"));

const run = vi.hoisted(() => ({ calls: [] as Array<{ exe: string; args: string[]; timeout: number; input?: string; script?: string; text?: string }> }));
const world = vi.hoisted(() => ({ tts: "none", sidecar: null as Buffer | null, voxcpm: null as Buffer | null }));

vi.mock("node:child_process", async (original) => ({
  ...(await original<typeof import("node:child_process")>()),
  execFileSync: (exe: string, args: string[], options: { timeout: number; input?: string }) => {
    const script = args.find((a) => /\.(?:py|ps1)$/.test(a));
    const code = script ? readFileSync(script, "utf-8") : undefined;
    const textFile = /ReadAllText\('([^']+)'/.exec(code ?? "")?.[1];
    run.calls.push({ exe, args, timeout: options.timeout, input: options.input, script: code, text: textFile ? readFileSync(textFile, "utf-8") : undefined });
    const out = /SetOutputToWaveFile\('([^']+)'/.exec(code ?? "")?.[1] ?? args[args.length - 1];
    writeFileSync(out, "wav");
  },
}));
vi.mock("./capabilities.js", () => ({ detectCapabilities: async () => ({ tts: world.tts }) }));
vi.mock("./tts-sidecars.js", () => ({
  trySidecarSynth: async (_port: number, label: string) => (label === "voxcpm" ? world.voxcpm : null),
  tryLiteSynth: async () => world.sidecar,
}));

const { synthesizeKokoro, synthesizePiper, synthesizeWinSapi } = await import("./tts-local.js");
const { synthesize } = await import("./tts-synthesize.js");

const DRAFT = "Pay José $1500 and Müller €12000, ref 20417 (it is due at the end of the month). It’s “final”.";
const SPOKEN = "Pay José $1500 and Müller €12000, ref 20417 (it is due at the end of the month). It's \"final\".";

beforeEach(() => { run.calls = []; world.tts = "none"; world.sidecar = null; world.voxcpm = null; });

describe("the fallback voices are given all of the text", () => {
  it("Kokoro, in pieces it can say whole", () => {
    expect(String(synthesizeKokoro(DRAFT))).toBe("wav");
    expect(JSON.parse(run.calls[0].args[1])).toEqual([SPOKEN]);

    const long = `${"word ".repeat(599)}20417`;
    synthesizeKokoro(long);
    const pieces = JSON.parse(run.calls[1].args[1]) as string[];
    expect(pieces.join(" ")).toBe(long);
    for (const piece of pieces) expect(piece.length).toBeLessThanOrEqual(350);
    expect(run.calls[1].script).toContain("json.loads(sys.argv[1])");
    expect(run.calls[1].timeout).toBeGreaterThan(run.calls[0].timeout);
  });

  it("a site in brackets among it", async () => {
    world.tts = "kokoro";
    await synthesize("Order from the shop (example.com) by Friday.");
    expect(JSON.parse(run.calls[0].args[1])).toEqual(["Order from the shop (example.com) by Friday."]);
  });

  it("Piper, on one line: it writes its file anew for each", () => {
    synthesizePiper(`${DRAFT}\nThanks`);
    expect(run.calls[0].input).toBe(`${SPOKEN} Thanks`);
  });

  it("Windows' voice, from a file and never from the script, where a curly quote ends the string", () => {
    synthesizeWinSapi("José’; Remove-Item x; ’ 山田");
    expect(run.calls[0].text).toBe("José'; Remove-Item x; ' 山田");
    expect(run.calls[0].script).not.toContain("Remove-Item");
    expect(run.calls[0].script?.startsWith("\uFEFF")).toBe(true);
    const textFile = /ReadAllText\('([^']+)'/.exec(run.calls[0].script ?? "")?.[1] ?? "";
    expect(textFile).not.toBe("");
    expect(existsSync(textFile)).toBe(false);
  });
});

describe("what a voice left out is reported", () => {
  const wav = Buffer.from("wav");
  it.each([
    ["kokoro", () => { world.tts = "kokoro"; }],
    ["piper", () => { world.tts = "piper"; }],
    ["the Lite sidecar", () => { world.sidecar = wav; }],
  ])("%s", async (_name, up) => {
    up();
    expect(await synthesize(DRAFT)).toEqual({ audio: wav, unsaid: false });
    expect(await synthesize("Meet 山田 at 5")).toEqual({ audio: wav, unsaid: true });
  });

  it("a block of code on the voices that skip it", async () => {
    world.tts = "piper";
    expect((await synthesize("Run:\n```ts\nconst a = 1;\n```\nDone.")).unsaid).toBe(true);
  });

  it("not on a voice that speaks the language", async () => {
    world.voxcpm = wav;
    expect(await synthesize("Meet 山田 at 5")).toEqual({ audio: wav, unsaid: false });
  });
});
