// Local-binary TTS engines, in quality order:
//   - synthesizeKokoro: Kokoro ONNX via Python. ChatGPT-quality.
//   - synthesizePiper: Piper. Good quality, instant, ONNX-direct.
//   - synthesizeWinSapi: Windows SAPI (System.Speech.Synthesis). Built into
//     every Windows box — robotic 2003-era voice but always-available
//     floor, beats silent text-only fallback.
//
// Each returns Buffer.alloc(0) on failure so the caller's "is there any
// audio" check (`if (buf.length > 0) return buf`) keeps the routing chain
// flat.

import { execFileSync } from "node:child_process";
import { writeFileSync, readFileSync, existsSync, unlinkSync } from "node:fs";

import { createLogger } from "../logger.js";
import { kokoroModel, kokoroVoicesFile, piperExe, piperVoice, tmpPath } from "./paths.js";
import { splitForSpeech } from "./speech-pieces.js";
import { cleanForTTS } from "./text-cleaning.js";

const logger = createLogger("voice");

/** Kokoro takes 510 sounds at a time and drops the rest of a longer run
 *  without a mark in it, so it is handed pieces well under that. */
const KOKORO_PIECE_CHARS = 350;

/** `base` is enough for the 2,000 characters these engines used to be cut to;
 *  a voice note holds up to 3,000 (bridge-voice/reply.ts). */
const timeFor = (text: string, base: number): number => Math.round(base * Math.max(1, text.length / 2_000));

export function synthesizeKokoro(
  text: string,
  voice: string = "am_onyx",
  speed: number = 1.15,
): Buffer {
  const clean = cleanForTTS(text);
  if (!clean) return Buffer.alloc(0);

  const outPath = tmpPath("wav");

  try {
    // Run Kokoro via temp Python script (cmd.exe mangles inline Python).
    const pyScriptPath = tmpPath("py");
    const pyScript = `
import json, sys, wave, numpy as np
from kokoro_onnx import Kokoro
k = Kokoro('${kokoroModel().replace(/\\/g, "/")}', '${kokoroVoicesFile().replace(/\\/g, "/")}')
said = [k.create(piece, voice=sys.argv[2], speed=float(sys.argv[3]), lang='en-us') for piece in json.loads(sys.argv[1])]
samples, sr = np.concatenate([s for s, _ in said]), said[0][1]
with wave.open(sys.argv[4], 'wb') as f:
    f.setnchannels(1)
    f.setsampwidth(2)
    f.setframerate(sr)
    f.writeframes((samples * 32767).astype(np.int16).tobytes())
`.trim();

    writeFileSync(pyScriptPath, pyScript, "utf-8");
    try {
      execFileSync("python", [pyScriptPath, JSON.stringify(splitForSpeech(clean, KOKORO_PIECE_CHARS)), voice, String(speed), outPath.replace(/\\/g, "/")], {
        timeout: timeFor(clean, 30_000),
        stdio: "ignore",
      });
    } finally {
      try { unlinkSync(pyScriptPath); } catch {}
    }

    if (existsSync(outPath)) return readFileSync(outPath);
    return Buffer.alloc(0);
  } finally {
    try { unlinkSync(outPath); } catch {}
  }
}

export function synthesizePiper(text: string): Buffer {
  const clean = cleanForTTS(text);
  if (!clean) return Buffer.alloc(0);

  const outPath = tmpPath("wav");

  try {
    execFileSync(piperExe(), [
      "--model", piperVoice(),
      "--output_file", outPath,
    ], {
      input: clean,
      timeout: timeFor(clean, 15_000),
      stdio: ["pipe", "ignore", "ignore"],
    });

    if (existsSync(outPath)) return readFileSync(outPath);
    return Buffer.alloc(0);
  } catch {
    return Buffer.alloc(0);
  } finally {
    try { unlinkSync(outPath); } catch {}
  }
}

// Synchronous PowerShell call — produces a 16kHz/mono/PCM WAV via
// System.Speech.Synthesis. Quality is low (robotic, classic Windows
// narrator-tier) but it works zero-install on every Windows box, which
// makes it the right always-available floor for bridge voice replies
// when no real engine is up. Skipped on non-Windows.
export function synthesizeWinSapi(text: string): Buffer {
  const clean = cleanForTTS(text);
  if (!clean) return Buffer.alloc(0);
  const outPath = tmpPath("wav");
  // The words go in a file of their own, read as UTF-8: Windows PowerShell 5.1
  // reads the script itself in the PC's old codepage, which turned "José" into
  // "JosÃ©", and it takes a curly quote for the end of a quoted string.
  const textPath = tmpPath("txt", "sapi_");
  const ps = `
Add-Type -AssemblyName System.Speech
$s = New-Object System.Speech.Synthesis.SpeechSynthesizer
$s.SetOutputToWaveFile('${outPath.replace(/'/g, "''")}')
$s.Speak([IO.File]::ReadAllText('${textPath.replace(/'/g, "''")}', [Text.Encoding]::UTF8))
$s.Dispose()
`.trim();
  const scriptPath = tmpPath("ps1", "sapi_");
  try {
    writeFileSync(textPath, clean, "utf-8");
    // With a BOM, so a data folder under "C:\\Users\\José" is found.
    writeFileSync(scriptPath, `\uFEFF${ps}`, "utf-8");
    try {
      execFileSync("powershell", ["-NoProfile", "-ExecutionPolicy", "Bypass", "-File", scriptPath], {
        timeout: timeFor(clean, 30_000), stdio: "ignore", windowsHide: true,
      });
    } finally {
      try { unlinkSync(scriptPath); } catch {}
      try { unlinkSync(textPath); } catch {}
    }
    if (existsSync(outPath)) {
      const buf = readFileSync(outPath);
      logger.info(`[synthesize] win-sapi bytes=${buf.length}`);
      return buf;
    }
    return Buffer.alloc(0);
  } catch (e) {
    logger.warn(`[synthesize] win-sapi failed: ${(e as Error).message}`);
    return Buffer.alloc(0);
  } finally {
    try { unlinkSync(outPath); } catch {}
  }
}
