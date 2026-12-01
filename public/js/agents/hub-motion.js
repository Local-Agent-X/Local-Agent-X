// The hub's motion, kept cheap: only transform and opacity move (the
// compositor does the work), nothing loops in script, and nothing runs while
// the window is hidden or for a user who asked for reduced motion. The
// breathing ring and the badge pop are CSS (css/agents-hub.css); this module
// sends the hand-off dot and pauses the CSS while the window is hidden.

const FLIGHT_MS = 900;

export function reducedMotion() {
  return !!(window.matchMedia && window.matchMedia('(prefers-reduced-motion: reduce)').matches);
}

/** The target glows once: it has just been handed something. */
function glow(card) {
  card.classList.remove('glow');
  void card.offsetWidth; // restart the glow
  card.classList.add('glow');
}

/**
 * A dot travels from `fromEl` to the card `toCard` along an arc, inside
 * `layer` (the hub, which the dot is positioned against). With reduced motion,
 * or while the window is hidden, the card only glows.
 */
export function flowBetween(layer, fromEl, toCard) {
  if (document.hidden || reducedMotion() || typeof Element.prototype.animate !== 'function') { glow(toCard); return; }
  const base = layer.getBoundingClientRect();
  const a = fromEl.getBoundingClientRect();
  const b = toCard.querySelector('.hub-av')?.getBoundingClientRect() || toCard.getBoundingClientRect();
  const x1 = a.left - base.left + a.width / 2 - 5, y1 = a.top - base.top + a.height / 2 - 5;
  const x2 = b.left - base.left + b.width / 2 - 5, y2 = b.top - base.top + b.height / 2 - 5;
  const mx = (x1 + x2) / 2, my = Math.min(y1, y2) - 40;
  const dot = document.createElement('div');
  dot.className = 'hub-flow';
  layer.appendChild(dot);
  const flight = dot.animate([
    { transform: `translate(${x1}px, ${y1}px) scale(.6)` },
    { transform: `translate(${mx}px, ${my}px) scale(1)`, offset: 0.5 },
    { transform: `translate(${x2}px, ${y2}px) scale(.6)` },
  ], { duration: FLIGHT_MS, easing: 'cubic-bezier(.4, 0, .2, 1)' });
  const land = () => { dot.remove(); glow(toCard); };
  flight.onfinish = land;
  flight.oncancel = land;
}

/** While the window is hidden the hub's CSS animations stand still. */
export function watchVisibility(hub) {
  const sync = () => hub.classList.toggle('hub-paused', document.hidden);
  document.addEventListener('visibilitychange', sync);
  sync();
}
