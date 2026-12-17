// Live audio levels from the backend, held in motion values so they never re-render
// React — the bars read them directly.
//
// The backend sends at most ~120 updates a second. Each frame the levels ease toward the
// latest values, so on a 144/240 Hz screen the bars move on every refresh instead of
// holding still between updates. requestAnimationFrame runs at whatever rate the
// island's current screen refreshes at, so this follows the display automatically,
// monitor to monitor. The easing is a few milliseconds: no visible lag.
import { motionValue } from "motion/react";
import { bridge } from "../bridge";

export const BANDS = 6;
export const levels = Array.from({ length: BANDS }, () => motionValue(0));

const target = new Array<number>(BANDS).fill(0);
const TAU = 7; // ms: time constant of the easing
let raf = 0;
let last = 0;

function frame(now: number) {
  const dt = Math.min(50, now - (last || now - 16));
  last = now;
  const k = 1 - Math.exp(-dt / TAU);
  let moving = false;
  for (let i = 0; i < BANDS; i++) {
    const cur = levels[i].get();
    const next = cur + (target[i] - cur) * k;
    if (Math.abs(target[i] - next) > 0.0005) {
      levels[i].set(next);
      moving = true;
    } else if (cur !== target[i]) {
      levels[i].set(target[i]);
    }
  }
  raf = moving ? requestAnimationFrame(frame) : 0;
  if (!raf) last = 0;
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
    if (!raf) raf = requestAnimationFrame(frame);
    raw.forEach((cb) => cb(target));
  });
}
