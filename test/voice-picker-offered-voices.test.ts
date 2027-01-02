// @vitest-environment happy-dom
//
// A voice the picker offers for a tier fits that tier. voiceFitsTier used to
// match ids against its own English-only pattern, so a Spanish, French, Hindi,
// Italian, Japanese, Portuguese or Chinese Kokoro voice was saved when picked,
// then shown as the English default in Settings and blank in the chat bar.
// Runs the real picker and chat status bar scripts in app.html's order, over
// the server's real voice list.
import { describe, it, expect, beforeEach, vi } from "vitest";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { kokoroVoiceList } from "../src/voice/tier4/kokoro-voices.js";

const source = [
  "chat-model-pin.js", "chat-scope-chips.js", "chat-permission.js", "chat-status-bar.js",
  "voice-picker-catalog.js", "voice-picker.js", "voice-picker-prereqs.js", "voice-picker-options.js",
].map((f) => readFileSync(join(__dirname, "../public/js", f), "utf8")).join("\n");

interface Tier { id: string; settings: Record<string, string> }
interface Page {
  TIERS: Tier[];
  getTierById: (id: string) => Tier;
  voiceFitsTier: (voice: string, tier: Tier) => boolean;
  _voiceListForTier: (tierId: string, current: string) => string;
  loadVoicePicker: (saved: Record<string, unknown>) => Promise<void>;
  onVoicePickChange: (voice: string) => Promise<void>;
  _primeLaxSettings: () => Promise<void>;
  updateStatusBar: (force?: boolean) => void;
}

/** settings.json as the server holds it: GET returns it, POST merges into it. */
let settings: Record<string, unknown> = {};

const ROUTES: Record<string, () => unknown> = {
  "/api/settings": () => ({ ...settings }),
  "/api/voice/tier4/voices": () => ({ default: "am_michael", voices: kokoroVoiceList() }),
  "/api/voices/setup/status": () => ({ tiers: [] }),
  "/api/secrets": () => [],
};
const route = (url: string) => {
  if (!ROUTES[url]) throw new Error(`unexpected request: ${url}`);
  return ROUTES[url]();
};
const apiFetch = async (url: string) => ({ ok: true, json: async () => route(url) });
const apiJson = async (url: string) => route(url);
const apiPost = async (url: string, body: Record<string, unknown>) => {
  expect(url).toBe("/api/settings");
  Object.assign(settings, body);
};

/** A page load: fresh scripts and DOM; localStorage and the server's settings stay. */
async function loadPage(): Promise<Page> {
  document.body.innerHTML = `
    <span id="composer-chips"></span><span id="status-bar-dynamic"></span>
    <div id="voice-pop" style="display:none"></div>
    <select id="cfg-voice-tier"></select><select id="cfg-voice-voice"></select>`;
  const page = new Function(
    "esc", "laxResolveActiveProvider", "laxProviderLabel", "laxDisconnectedReason", "openSettings", "apiFetch", "apiJson", "apiPost",
    `${source}
    return { TIERS: C.TIERS, getTierById, voiceFitsTier, _voiceListForTier, loadVoicePicker,
      onVoicePickChange, _primeLaxSettings, updateStatusBar };`,
  )(String, () => null, String, String, () => undefined, apiFetch, apiJson, apiPost) as Page;
  await page._primeLaxSettings();
  await page.loadVoicePicker({ ...settings });
  page.updateStatusBar(true);
  return page;
}

/** The voices the dropdown lists for a tier, read from the options it renders. */
function offered(page: Page, tierId: string): string[] {
  const sel = document.createElement("select");
  sel.innerHTML = page._voiceListForTier(tierId, "");
  return [...sel.querySelectorAll("option")].map((o) => o.value);
}

/** The option a dropdown marks as the current voice; null when it marks none. */
const marked = (id: string) => document.querySelector(`#${id} option[selected]`)?.getAttribute("value") ?? null;

beforeEach(() => {
  localStorage.clear();
  settings = {};
  Object.assign(window, {
    _voxcpmVoices: [{ id: "optimus", name: "Optimus" }],
    _chatterboxVoices: [{ id: "narrator", name: "Narrator" }],
  });
  vi.stubGlobal("speechSynthesis", {
    getVoices: () => [{ name: "Microsoft Zira - English (United States)", lang: "en-US", default: true }],
  });
});

describe("voiceFitsTier and the voices the picker offers", () => {
  it("accepts every voice offered for every tier", async () => {
    const page = await loadPage();
    expect(page.TIERS.length).toBeGreaterThan(0);
    for (const tier of page.TIERS) {
      const voices = offered(page, tier.id);
      expect(voices.length, tier.id).toBeGreaterThan(0);
      expect(voices.filter((v) => !page.voiceFitsTier(v, tier)), tier.id).toEqual([]);
    }
  });

  it("the Local list holds all the server's Kokoro voices, and Studio adds the clones", async () => {
    const page = await loadPage();
    const kokoro = kokoroVoiceList().map((v) => v.id).sort();
    expect(offered(page, "local").sort()).toEqual(kokoro);
    expect(offered(page, "studio").sort()).toEqual([...kokoro, "vx:optimus", "cb:narrator"].sort());
  });

  it("rejects a voice the tier does not offer", async () => {
    const page = await loadPage();
    const fits = (voice: string, tierId: string) => page.voiceFitsTier(voice, page.getTierById(tierId));
    for (const junk of ["en-US-AriaNeural", "vx:optimus", "zf_nobody", "_", "junk", ""]) {
      expect(fits(junk, "local"), junk).toBe(false);
    }
    for (const junk of ["en-US-AriaNeural", "zf_nobody", "junk"]) expect(fits(junk, "studio"), junk).toBe(false);
    for (const junk of ["zf_xiaobei", "am_michael", "en-US-NobodyNeural"]) expect(fits(junk, "edge"), junk).toBe(false);
  });
});

describe("a picked voice after a reload", () => {
  const picks = ["zf_xiaobei", "ef_dora", "ff_siwis", "hf_alpha", "if_sara", "jf_alpha", "pf_dora", "af_bella", "bm_george"];

  for (const tierId of ["local", "studio"]) {
    it.each(picks)(`%s stays selected on the ${tierId} tier, in Settings and the chat bar`, async (voice) => {
      settings = { ...(await loadPage()).getTierById(tierId).settings };
      await (await loadPage()).onVoicePickChange(voice);
      expect(settings).toMatchObject({ voiceTier4Voice: voice, ttsVoice: voice });

      await loadPage();
      expect(marked("cfg-voice-voice")).toBe(voice);
      expect(marked("voice-quick-select")).toBe(voice);
    });
  }

  it.each(["en-US-AriaNeural", "vx:optimus", "junk"])("%s saved on the Local tier falls back to the default", async (voice) => {
    settings = { ...(await loadPage()).getTierById("local").settings, voiceTier4Voice: voice, ttsVoice: voice };
    await loadPage();
    expect(marked("cfg-voice-voice")).toBe("am_michael");
    expect(marked("voice-quick-select")).toBeNull();
  });
});
