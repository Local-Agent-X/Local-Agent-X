/**
 * A theme's overlay: a panel of its own drawn ON TOP of the app, in one
 * corner of the window (a game's minimap and gauges, a status plate). The
 * moving layer (Skin.effect) is drawn behind the panels, so anything it draws
 * under a solid panel is hidden; the overlay is how a theme shows something
 * over them.
 *
 * Its code is the same kind as the moving layer's, draw(ctx, s, dt), and runs
 * the same way (public/js/skin-effect-frame.js): a sandboxed frame with no
 * origin and no network. It reads the state the page posts it, which for the
 * overlay adds the subscription usage left (GET /api/usage/limits). On the
 * page (public/js/skin-overlay.js):
 *   - the frame itself never takes a click;
 *   - its click spots are this file's list, each running one of the fixed
 *     OVERLAY_ACTIONS here, never code the theme wrote;
 *   - the whole overlay is set aside while an approval card or a threat
 *     consent button is waiting, so it can never cover or imitate Approve.
 */
export const SKIN_OVERLAY_FILE = "overlay.js";
export const OVERLAY_CORNERS = ["top-right", "top-left", "bottom-right", "bottom-left"] as const;
export type OverlayCorner = (typeof OVERLAY_CORNERS)[number];

/** What a click spot can do: open a part of the app, nothing more. */
export const OVERLAY_ACTIONS = {
  settings: "opens Settings",
  themes: "opens Settings at Appearance, where themes are",
  new_chat: "starts a new chat",
  toggle_sidebar: "shows or hides the left panel",
  toggle_agents: "shows or hides the right panel",
} as const;
export type OverlayAction = keyof typeof OVERLAY_ACTIONS;

export interface OverlaySpot {
  /** Where in the overlay's box, px from its top left. */
  x: number; y: number; w: number; h: number;
  action: OverlayAction;
  /** Read by screen readers and shown on hover. */
  label: string;
}

export interface SkinOverlay {
  /** The code's file name in the skin's folder. */
  code: string;
  corner: OverlayCorner;
  /** The box, in CSS px, and how far it sits from its corner. */
  width: number; height: number;
  offsetX: number; offsetY: number;
  spots: OverlaySpot[];
}

export const OVERLAY_MAX = { width: 480, height: 640, offset: 400, spots: 8 } as const;

const isObj = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);
const int = (v: unknown, min: number, max: number, dflt: number): number =>
  typeof v === "number" && Number.isFinite(v) ? Math.round(Math.min(max, Math.max(min, v))) : dflt;

function spotOf(raw: unknown, width: number, height: number): OverlaySpot | null {
  if (!isObj(raw) || typeof raw.action !== "string" || !Object.hasOwn(OVERLAY_ACTIONS, raw.action)) return null;
  const x = int(raw.x, 0, width - 8, 0), y = int(raw.y, 0, height - 8, 0);
  const action = raw.action as OverlayAction;
  const label = typeof raw.label === "string" && raw.label.trim() ? raw.label.trim().slice(0, 40) : OVERLAY_ACTIONS[action];
  return { x, y, w: int(raw.w, 8, width - x, 32), h: int(raw.h, 8, height - y, 32), action, label };
}

/** The overlay as it may be applied: every number clamped, every spot inside the box. */
export function normalizeOverlay(raw: unknown, codeFile: string | undefined): SkinOverlay | undefined {
  if (!isObj(raw) || codeFile !== SKIN_OVERLAY_FILE) return undefined;
  const width = int(raw.width, 64, OVERLAY_MAX.width, 240);
  const height = int(raw.height, 64, OVERLAY_MAX.height, 240);
  const spots = (Array.isArray(raw.spots) ? raw.spots : [])
    .map((s) => spotOf(s, width, height)).filter((s): s is OverlaySpot => !!s).slice(0, OVERLAY_MAX.spots);
  return {
    code: SKIN_OVERLAY_FILE,
    corner: OVERLAY_CORNERS.find((c) => c === raw.corner) ?? "top-right",
    width, height,
    offsetX: int(raw.offsetX, 0, OVERLAY_MAX.offset, 12), offsetY: int(raw.offsetY, 0, OVERLAY_MAX.offset, 48),
    spots,
  };
}
