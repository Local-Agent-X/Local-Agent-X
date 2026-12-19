// The voice sidecar's vocabulary (stt_vocab), run in its own Python (no model,
// no GPU): the names Handler mode sends reach Whisper as hotwords, likeliest
// first, and fit its 223-token prompt beside the agent's last reply.
// 2026-12-19: "switch to Claude Code" was heard "Switch to Clawed Code".
import { describe, expect, it } from "vitest";
import { execFileSync } from "node:child_process";
import { existsSync } from "node:fs";
import { userInfo } from "node:os";
import { join } from "node:path";
import { PYTHON_EXE } from "../routes/bridges/voice-setup/tiers.js";

// The Lite tier's interpreter (tiers.ts), found from the account's real home,
// as sidecar-stt-keep.test.ts does. Skipped where none is installed.
const python = join(userInfo().homedir, ".lax", "python-voice", "venv", PYTHON_EXE);
const check = join(process.cwd(), "python", "voice", "tests", "check_vocabulary.py");

describe("voice sidecar vocabulary", () => {
  it.skipIf(!existsSync(python))("gives Whisper the names that fit, likeliest first", () => {
    const out = execFileSync(python, ["-I", check], { encoding: "utf8", timeout: 60_000 });
    expect(out).not.toMatch(/FAIL/);
    expect(out.match(/^ok /gm)).toHaveLength(13);
  });
});
