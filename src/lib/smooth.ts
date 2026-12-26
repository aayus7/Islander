// Small helpers that keep the first opening as smooth as the later ones.
import { cancelFrame, frame, type MotionValue } from "motion/react";
import { useEffect, useRef } from "react";
import { send } from "./native";

/* ---- when the screen freezes ----
 * Animations run on the clock. When nothing reaches the screen for a moment (the graphics driver
 * preparing something it draws for the first time, a busy PC) the clock runs on, and once the
 * picture is back the animation is over: the island was suddenly just there. So while these
 * values are animating, watch the time between frames: after a gap, `again` puts them back to
 * what was last on screen, before this frame is drawn, and they carry on from there. */
const FREEZE = 90; // ms
export function useFreezeGuard(values: MotionValue<number>[], again: (from: number[], speed: number[]) => void) {
  const cb = useRef(again);
  cb.current = again;
  const mvs = useRef(values);
  useEffect(() => {
    const vs = mvs.current;
    let last = 0;
    let shown: number[] = [];
    let speed: number[] = [];
    let on = false;
    const keep = () => {
      shown = vs.map((v) => v.get());
      speed = vs.map((v) => v.getVelocity());
    };
    // (Runs after the values have moved for this frame and before it's drawn.)
    const check = ({ timestamp }: { timestamp: number }) => {
      if (timestamp - last > FREEZE) cb.current(shown, speed);
      last = timestamp;
      if (vs.some((v) => v.isAnimating())) keep();
      else {
        cancelFrame(check);
        on = false;
      }
    };
    const offs = vs.map((v) =>
      v.on("animationStart", () => {
        if (on) return;
        on = true;
        last = performance.now();
        keep();
        frame.preRender(check, true);
      }),
    );
    return () => {
      offs.forEach((f) => f());
      cancelFrame(check);
    };
  }, []);
}

/* ---- waking up ----
 * With nothing moving, the island draws no frames at all, and after a while everything it
 * needs to draw (the browser's compositor, the graphics chip, Windows' own compositor) has
 * gone to sleep. The first frames of an opening then paid for waking it all up. The app says
 * when the cursor is on its way to the island; a few frames of an invisible speck get
 * everything running in the fraction of a second before it arrives. */
let speck: HTMLDivElement | null = null;
let waking = false;
export function wakeUp() {
  if (waking) return;
  waking = true;
  if (!speck) {
    speck = document.createElement("div");
    speck.style.cssText = "position:fixed;left:0;top:0;width:2px;height:2px;pointer-events:none;will-change:opacity;background:#000;opacity:0.004";
    document.body.appendChild(speck);
  }
  let n = 0;
  const step = () => {
    speck!.style.opacity = n % 2 ? "0.004" : "0.006";
    if (++n < 30) requestAnimationFrame(step);
    else waking = false;
  };
  requestAnimationFrame(step);
}

/* ---- after a memory clean-up ----
 * Tells when the browser has done a full clean-up (a throwaway object being collected is the
 * sign). At most once a minute, and a moment later rather than right on top of it. The ones
 * during launch don't count: the launch warm-up is still running then. */
const EVERY = 60_000;
const LAUNCH = 14_000;
export function afterCleanUp(cb: () => void): () => void {
  if (typeof FinalizationRegistry === "undefined") return () => {};
  let dead = false;
  let timer = 0;
  let last = -Infinity;
  const watch = () => reg.register({}, 0);
  const reg = new FinalizationRegistry(() => {
    if (dead) return;
    timer = window.setTimeout(() => {
      last = performance.now();
      cb();
      watch();
    }, Math.max(1500, last + EVERY - performance.now()));
  });
  timer = window.setTimeout(watch, LAUNCH);
  return () => {
    dead = true;
    clearTimeout(timer);
  };
}

/* ---- how smooth was it? ----
 * Times the frames of an opening, so "the first one is jittery" can be checked with numbers
 * from the PC it happened on. The app keeps a short local file (perf.log, never sent anywhere). */
let opens = 0;
let slowNotes = 0;
export function timeOpening(tab: () => string) {
  const n = ++opens;
  const start = performance.now();
  const dts: number[] = [];
  let last = 0;
  let raf = requestAnimationFrame(function step(t) {
    if (last) dts.push(t - last);
    last = t;
    if (performance.now() - start < 650) raf = requestAnimationFrame(step);
    else done();
  });
  const done = () => {
    if (dts.length < 3) return;
    const worst = Math.max(...dts);
    // The first few of every launch, and later ones only when something hitched.
    if (n > 5 && (worst < 45 || ++slowNotes > 40)) return;
    const typical = [...dts].sort((a, b) => a - b)[dts.length >> 1];
    send("perf_note", {
      msg: `open #${n} on ${tab()}: ${dts.length} frames, typical ${typical.toFixed(1)} ms, worst ${worst.toFixed(1)} ms (frame ${dts.indexOf(worst) + 1}), late ${dts.filter((d) => d > typical * 1.6).length}, page up ${(start / 1000).toFixed(0)} s`,
    });
  };
  return () => cancelAnimationFrame(raf);
}
