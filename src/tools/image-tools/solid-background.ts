/**
 * A picture with see-through parts, put on a solid background before an image
 * engine reads it. Engines read the colors and drop the transparency, and a
 * drawing exported with a transparent background is often black in every
 * pixel, visible or not: the engine saw a black picture and invented one. The
 * same line drawing of a house came back as a street scene transparent, and as
 * itself on white (ChatGPT route, live 2026-12-29).
 */

/** Light pictures (a white logo) would vanish on white, so they go on dark. */
const LIGHT_PICTURE = 200;
const BACKGROUNDS = { white: "#ffffff", "dark gray": "#303030" } as const;

export interface OnSolid { buf: Buffer; mime: string; background?: keyof typeof BACKGROUNDS }

/** How light the visible part of the picture is, 0 to 255. */
async function visibleLightness(buf: Buffer): Promise<number> {
  const sharp = (await import("sharp")).default;
  const { data } = await sharp(buf).resize(64, 64, { fit: "inside" }).toColorspace("srgb").ensureAlpha().raw().toBuffer({ resolveWithObject: true });
  let light = 0, seen = 0;
  for (let i = 0; i < data.length; i += 4) {
    light += (0.299 * data[i] + 0.587 * data[i + 1] + 0.114 * data[i + 2]) * data[i + 3];
    seen += data[i + 3];
  }
  return seen === 0 ? 0 : light / seen;
}

/** The picture as given when it is opaque or cannot be decoded (the engine then
 *  says what is wrong with it); otherwise a PNG on the background that shows it. */
export async function onSolidBackground(buf: Buffer, mime: string): Promise<OnSolid> {
  const sharp = (await import("sharp")).default;
  try {
    if ((await sharp(buf).stats()).isOpaque) return { buf, mime };
    const background = (await visibleLightness(buf)) > LIGHT_PICTURE ? "dark gray" : "white";
    return { buf: await sharp(buf).rotate().flatten({ background: BACKGROUNDS[background] }).png().toBuffer(), mime: "image/png", background };
  } catch {
    return { buf, mime };
  }
}

/** An inline image (a data URL) on a solid background; anything else as given. */
export async function solidDataUrl(url: string): Promise<string> {
  const m = /^data:(image\/[a-z+]+);base64,(.+)$/is.exec(url);
  if (!m) return url;
  const solid = await onSolidBackground(Buffer.from(m[2], "base64"), m[1].toLowerCase());
  return solid.background ? `data:${solid.mime};base64,${solid.buf.toString("base64")}` : url;
}
