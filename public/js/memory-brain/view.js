// The camera: it circles a target, turns by itself until the user takes over,
// and flies to a topic when one is opened. Holds the projection too, so names can
// be placed (and picked) with or without a WebGL scene behind them.

export const FOV = 32; // degrees, top to bottom
const FOCAL = 1 / Math.tan((FOV * Math.PI) / 360);
const SPIN = 0.09; // radians a second
const HOME = { yaw: 0.55, pitch: 0.2, target: [0, -0.13, 0] };
const HALF_LENGTH = 1.55; // what must fit across and down at the home distance
const HALF_HEIGHT = 1.12;

export function createView() {
  let width = 1;
  let height = 1;
  let zoom = 1;
  const now = { yaw: HOME.yaw, pitch: HOME.pitch, dist: 0, target: [...HOME.target] };
  const want = { ...now, target: [...HOME.target] };
  let focus = null;

  function wantedDistance() {
    const whole = FOCAL * Math.max(HALF_HEIGHT, (HALF_LENGTH * height) / width) + 0.7;
    return (focus ? focus.dist : whole) * zoom;
  }

  return {
    get width() { return width; },
    get height() { return height; },
    resize(w, h) {
      width = w;
      height = h;
      if (!now.dist) now.dist = wantedDistance() * 1.25; // the first view eases in
    },
    turn(dx, dy) {
      want.yaw -= dx * 0.006;
      want.pitch = Math.min(1.2, Math.max(-0.7, want.pitch + dy * 0.005));
    },
    zoomBy(factor) { zoom = Math.min(1.5, Math.max(0.35, zoom * factor)); },
    // Swing round to the side the topic is on and move in.
    flyTo({ p, r }) {
      const yaw = Math.atan2(p[0], p[2]);
      want.yaw += Math.atan2(Math.sin(yaw - want.yaw), Math.cos(yaw - want.yaw));
      want.pitch = 0.15;
      want.target = [...p];
      focus = { dist: Math.max(1.9, r * 8) };
      zoom = 1;
    },
    flyHome() {
      want.pitch = HOME.pitch;
      want.target = [...HOME.target];
      focus = null;
      zoom = 1;
    },
    step(seconds, spinning) {
      if (spinning) want.yaw += SPIN * seconds;
      const ease = 1 - Math.exp(-seconds * 4.5);
      now.yaw += (want.yaw - now.yaw) * ease;
      now.pitch += (want.pitch - now.pitch) * ease;
      now.dist += (wantedDistance() - now.dist) * ease;
      for (let k = 0; k < 3; k++) now.target[k] += (want.target[k] - now.target[k]) * ease;
    },
    eye() {
      const flat = Math.cos(now.pitch) * now.dist;
      return [
        now.target[0] + flat * Math.sin(now.yaw),
        now.target[1] + Math.sin(now.pitch) * now.dist,
        now.target[2] + flat * Math.cos(now.yaw),
      ];
    },
    target() { return now.target; },
    // World point → pixels, with the depth and how many pixels one unit takes there.
    project(p) {
      const [x, y, z] = p.map((v, k) => v - now.target[k]);
      const sy = Math.sin(now.yaw), cy = Math.cos(now.yaw);
      const sp = Math.sin(now.pitch), cp = Math.cos(now.pitch);
      const depth = now.dist - (x * cp * sy + y * sp + z * cp * cy);
      const scale = (FOCAL * height) / 2 / Math.max(0.05, depth);
      return {
        x: width / 2 + (x * cy - z * sy) * scale,
        y: height / 2 - (-x * sp * sy + y * cp - z * sp * cy) * scale,
        depth,
        scale,
      };
    },
  };
}
