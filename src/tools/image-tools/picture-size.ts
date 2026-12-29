/**
 * The size a caller asks an image engine for, how each engine can be asked,
 * and what came back. No engine is taken at its word: the picture is measured,
 * and a shape that is not the one asked for is said in the result. An edit
 * asked for at 1024x1536 used to come back 718x2188 with nothing said.
 */

export interface Shape { width: number; height: number; label: string }

const NAMED_ASPECTS: Record<string, string> = { square: "1:1", landscape: "16:9", portrait: "9:16" };
/** The aspect ratios xAI's image endpoints take (docs.x.ai, REST reference). */
const XAI_ASPECTS = ["1:1", "3:4", "4:3", "9:16", "16:9", "2:3", "3:2", "9:19.5", "19.5:9", "9:20", "20:9", "1:2", "2:1", "21:9", "5:2"];
/** How far apart two shapes may be and still be the same one to the eye. */
const SAME_SHAPE = 0.03;

/** `size` as "1024x1536"; undefined for none or "auto", "invalid" otherwise. */
export function sizeArg(raw: unknown): Shape | undefined | "invalid" {
  const text = typeof raw === "string" ? raw.trim().toLowerCase() : "";
  if (!text || text === "auto") return undefined;
  const m = /^(\d{2,5})\s*[x×]\s*(\d{2,5})$/.exec(text);
  return m ? { width: Number(m[1]), height: Number(m[2]), label: `${m[1]}x${m[2]}` } : "invalid";
}

/** `aspect` as a ratio ("16:9") or a name ("portrait"); undefined when it is neither. */
export function aspectArg(raw: unknown): Shape | undefined {
  const text = typeof raw === "string" ? raw.trim().toLowerCase() : "";
  const ratio = NAMED_ASPECTS[text] ?? text;
  const m = /^(\d+(?:\.\d+)?):(\d+(?:\.\d+)?)$/.exec(ratio);
  return m && Number(m[1]) > 0 && Number(m[2]) > 0 ? { width: Number(m[1]), height: Number(m[2]), label: ratio } : undefined;
}

const apart = (a: Shape, b: Shape): number => Math.abs(Math.log((a.width / a.height) / (b.width / b.height)));

/** The xAI aspect ratio nearest to the shape asked for. */
export function xaiAspectOf(asked: Shape): string {
  const shapes = XAI_ASPECTS.map((ratio) => aspectArg(ratio)!);
  return shapes.reduce((best, one) => (apart(one, asked) < apart(best, asked) ? one : best)).label;
}

/** The prompt with the shape in it. The ChatGPT image route ignores its `size`
 *  field and picks a shape from the prompt's words; told there, it kept to it
 *  (checked live 2026-12-29: 0 of 5 by the field, 5 of 6 by the prompt). */
export function promptWithShape(prompt: string, asked: Shape | undefined): string {
  if (!asked) return prompt;
  const say = asked.label.includes("x") ? `Output image size: ${asked.label} pixels (width x height).` : `Output image aspect ratio: ${asked.label} (width:height).`;
  return `${prompt}\n\n${say}`;
}

/** A picture's size as it is shown; undefined when it cannot be read. Upright,
 *  which image-binary-meta's parseDimensions does not do: a phone photo is
 *  stored sideways, and would read as a different shape from its own edit. */
export async function measured(buf: Buffer): Promise<Shape | undefined> {
  const sharp = (await import("sharp")).default;
  try {
    const { width, height, orientation } = await sharp(buf).metadata();
    if (!width || !height) return undefined;
    const [w, h] = (orientation ?? 1) >= 5 ? [height, width] : [width, height];
    return { width: w, height: h, label: `${w}x${h}` };
  } catch {
    return undefined;
  }
}

/** The result's line on size: what came back, against what was asked for, or
 *  against the picture that was edited when no size was named. */
export async function sizeLine(result: Buffer, against: { asked?: Shape; source?: Shape }): Promise<string> {
  const got = await measured(result);
  if (!got) return "Size: could not be read from the returned image.";
  const { asked, source } = against;
  if (asked) {
    if (apart(got, asked) > SAME_SHAPE) return `Size: ${got.label}. This is NOT the shape asked for (${asked.label}): crop it or try again before using it, and tell the user if it stays wrong.`;
    if (asked.label.includes("x") && got.label !== asked.label) return `Size: ${got.label}, the shape asked for but not its pixel size (${asked.label}); resize it if the exact size matters.`;
  } else if (source && apart(got, source) > SAME_SHAPE) {
    return `Size: ${got.label}. The source is a different shape (${source.label}).`;
  }
  return `Size: ${got.label}`;
}
