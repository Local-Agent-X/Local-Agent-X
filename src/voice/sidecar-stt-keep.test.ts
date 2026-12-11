// The voice sidecar's "keep voice ready", run in its own Python (no model, no
// GPU): on, it holds the listening model with no call open; off, it frees it
// unless a call is using it. 2026-12-10: every call loaded the model first,
// 6-7 s before the caller could talk.
import { describe, expect, it } from "vitest";
import { execFileSync } from "node:child_process";
import { existsSync } from "node:fs";
import { userInfo } from "node:os";
import { join } from "node:path";
import { PYTHON_EXE } from "../routes/bridges/voice-setup/tiers.js";

// The Lite tier's interpreter (tiers.ts), found from the account's real home,
// as sidecar-tts-cancel.test.ts does. Skipped where none is installed.
const python = join(userInfo().homedir, ".lax", "python-voice", "venv", PYTHON_EXE);
const check = join(process.cwd(), "python", "voice", "tests", "check_stt_keep.py");

describe("voice sidecar keep voice ready", () => {
  it.skipIf(!existsSync(python))("holds the listening model while kept, frees it when not", () => {
    const out = execFileSync(python, ["-I", check], { encoding: "utf8", timeout: 60_000 });
    expect(out).not.toMatch(/FAIL/);
    expect(out.match(/^ok /gm)).toHaveLength(7);
  });
});
