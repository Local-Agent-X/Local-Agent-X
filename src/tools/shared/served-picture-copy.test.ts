// The copy kept of a web picture is found by name, so it is looked into too.
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, expect, it, vi } from "vitest";
import { PLAYLIST, PNG_START } from "./media-samples.test-helper.js";

const ws = vi.hoisted(() => ({ root: "" }));
vi.mock("../../config.js", async (original) => ({ ...(await original<object>()), getRuntimeConfig: () => ({ workspace: ws.root }) }));
import { keepWebPicture, keptWebPicture } from "./served-picture-copy.js";

ws.root = mkdtempSync(join(tmpdir(), "lax-web-picture-"));
afterAll(() => rmSync(ws.root, { recursive: true, force: true }));

it("fetches the picture when a file of its copy's name is no picture", async () => {
  const URL = "https://pictures.example/a.png";
  const fetchImage = vi.fn(async () => new Response(PNG_START, { headers: { "content-type": "image/png" } }));
  mkdirSync(join(ws.root, "images"), { recursive: true });
  const kept = await keepWebPicture(URL, fetchImage as never);
  writeFileSync(join(ws.root, kept), PLAYLIST);
  expect(keptWebPicture(URL)).toBeNull();
  expect(await keepWebPicture(URL, fetchImage as never)).toBe(kept);
  expect(readFileSync(join(ws.root, kept))).toEqual(PNG_START);
  expect(await keepWebPicture(URL, fetchImage as never)).toBe(kept);
  expect(fetchImage).toHaveBeenCalledTimes(2);
});
