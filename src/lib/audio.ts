// Live audio levels from the backend, held in a plain array: the bars read them directly and
// never re-render React.
//
// The backend sends about 60 updates a second. Each frame the levels ease toward the latest
// values, so on a 144/240 Hz screen the bars move on every refresh instead of holding still
// between updates. requestAnimationFrame runs at whatever rate the island's current screen
// refreshes at, so this follows the display automatically, monitor to monitor. The easing is
// a few milliseconds: no visible lag.
import { bridge } from "../bridge";

export const BANDS = 6;
export const levels: number[] = new Array<number>(BANDS).fill(0);

const target = new Array<number>(BANDS).fill(0);
const TAU = 8; // ms: time constant of the easing
let raf = 0;
let last = 0;

/** Something drawn from the levels. Called once per frame while they move; returns true to
 *  be called again next frame (it's still easing by itself, e.g. after pausing). */
type Painter = (dt: number) => boolean;
const painters = new Set<Painter>();

function frame(now: number) {
  const dt = Math.min(50, now - (last || now - 16));
  last = now;
  const k = 1 - Math.exp(-dt / TAU);
  let moving = false;
  for (let i = 0; i < BANDS; i++) {
    const next = levels[i] + (target[i] - levels[i]) * k;
    if (Math.abs(target[i] - next) > 0.0005) {
      levels[i] = next;
      moving = true;
    } else levels[i] = target[i];
  }
  painters.forEach((p) => {
    if (p(dt)) moving = true;
  });
  raf = moving ? requestAnimationFrame(frame) : 0;
  if (!raf) last = 0;
}
function wake() {
  // Nothing on screen shows the levels: no frames at all (they're just kept up to date).
  if (!painters.size) for (let i = 0; i < BANDS; i++) levels[i] = target[i];
  else if (!raf) raf = requestAnimationFrame(frame);
}

/** One shared frame loop for everything that draws the levels. */
export function paintLevels(p: Painter) {
  painters.add(p);
  wake();
  return () => void painters.delete(p);
}

/** Raw updates as they arrive from the backend (not eased), for analysis. */
const raw = new Set<(levels: readonly number[]) => void>();
export function onLevels(cb: (levels: readonly number[]) => void) {
  raw.add(cb);
  return () => void raw.delete(cb);
}

let started = false;
export function startAudio() {
  if (started) return;
  started = true;
  bridge.onAudio((arr) => {
    for (let i = 0; i < BANDS; i++) target[i] = arr[i] ?? 0;
    wake();
    raw.forEach((cb) => cb(target));
  });
}
