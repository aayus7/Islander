import { useEffect, useState } from "react";
import type { MediaSession } from "../bridge";

/** Re-render on an interval (only while `active`). */
export function useNow(active: boolean, ms = 250) {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    if (!active) return;
    setNow(Date.now());
    const id = setInterval(() => setNow(Date.now()), ms);
    return () => clearInterval(id);
  }, [active, ms]);
  return now;
}

export function livePosition(s: MediaSession, now: number) {
  const p = s.playing ? s.position + ((now - s.sampledAt) / 1000) * (s.rate ?? 1) : s.position;
  return s.duration > 0 ? Math.min(Math.max(p, 0), s.duration) : Math.max(p, 0);
}

export function fmtTime(sec: number) {
  sec = Math.max(0, Math.floor(sec));
  const h = Math.floor(sec / 3600);
  const m = Math.floor((sec % 3600) / 60);
  const s = String(sec % 60).padStart(2, "0");
  return h ? `${h}:${String(m).padStart(2, "0")}:${s}` : `${m}:${s}`;
}

const colorCache = new Map<string, string>();

/** A pleasant, stable colour per app when there's no artwork to sample. */
function seedColor(seed: string) {
  let h = 0;
  for (let i = 0; i < seed.length; i++) h = (h * 31 + seed.charCodeAt(i)) | 0;
  const hue = Math.abs(h) % 360;
  return `hsl(${hue}, 75%, 66%)`;
}

/**
 * The waveform takes its colour from the album art, like iOS.
 * Picks a saturated, reasonably bright average and lifts it so it reads on black.
 * Falls back to a per-app colour (never a shared grey), so switching sources always
 * changes the colour.
 */
export function useArtColor(src: string | null, seed = "") {
  const fallback = seedColor(seed || "media");
  const [color, setColor] = useState(() => (src && colorCache.get(src)) || fallback);
  useEffect(() => {
    if (!src) return setColor(fallback);
    const cached = colorCache.get(src);
    if (cached) return setColor(cached);
    let alive = true;
    const img = new Image();
    img.onload = () => {
      let out = fallback;
      try {
        const N = 24;
        const c = document.createElement("canvas");
        c.width = c.height = N;
        const ctx = c.getContext("2d", { willReadFrequently: true });
        if (ctx) {
          ctx.drawImage(img, 0, 0, N, N);
          const d = ctx.getImageData(0, 0, N, N).data;
          let r = 0, g = 0, b = 0, wsum = 0;
          for (let i = 0; i < d.length; i += 4) {
            const R = d[i], G = d[i + 1], B = d[i + 2], A = d[i + 3] / 255;
            const max = Math.max(R, G, B), min = Math.min(R, G, B);
            const sat = max === 0 ? 0 : (max - min) / max;
            // Transparent pixels (app icons) don't count.
            const w = (0.05 + sat * sat * (max / 255)) * A;
            r += R * w; g += G * w; b += B * w; wsum += w;
          }
          if (wsum > 0) {
            r /= wsum; g /= wsum; b /= wsum;
            // Lift brightness so the bars stay visible on pure black.
            const max = Math.max(r, g, b, 1);
            const lift = Math.max(1, 200 / max);
            out = `rgb(${Math.min(255, r * lift) | 0}, ${Math.min(255, g * lift) | 0}, ${Math.min(255, b * lift) | 0})`;
          }
        }
      } catch {
        // unreadable image → keep the per-app fallback
      }
      colorCache.set(src, out);
      if (colorCache.size > 80) colorCache.delete(colorCache.keys().next().value!);
      if (alive) setColor(out);
    };
    img.onerror = () => alive && setColor(fallback);
    img.src = src;
    return () => {
      alive = false;
    };
  }, [src, fallback]);
  return color;
}

/**
 * The waveform bars' colours, as on iOS: each bar takes the colour of the artwork at its own
 * spot across the picture (not one gradient), lifted enough to read on black.
 * Without artwork every bar uses `fallback`.
 */
const shadeCache = new Map<string, string[]>();
export function useArtShades(src: string | null, n: number, fallback: string): string[] {
  const key = `${n}|${src}`;
  const [got, setGot] = useState<{ key: string; shades: string[] } | null>(null);
  useEffect(() => {
    if (!src || shadeCache.has(key)) return;
    let alive = true;
    const img = new Image();
    img.onload = () => {
      try {
        const c = document.createElement("canvas");
        c.width = n * 4;
        c.height = 16;
        const ctx = c.getContext("2d", { willReadFrequently: true });
        if (!ctx) return;
        ctx.drawImage(img, 0, 0, c.width, c.height);
        const shades = Array.from({ length: n }, (_, i) => {
          // Its own strip and half of each neighbour's: soft steps, like the blurred cover.
          const x = Math.max(0, i * 4 - 2);
          const d = ctx.getImageData(x, 0, Math.min(8, c.width - x), c.height).data;
          let r = 0, g = 0, b = 0, sum = 0;
          for (let p = 0; p < d.length; p += 4) {
            // Lit parts of the picture count more than its black background.
            const w = 0.02 + (Math.max(d[p], d[p + 1], d[p + 2]) / 255) ** 2;
            r += d[p] * w; g += d[p + 1] * w; b += d[p + 2] * w; sum += w;
          }
          // Calmer than the white controls, as measured on iOS: about half as bright for a dark
          // cover, three quarters for a light one.
          const top = Math.max(r, g, b, 1e-6);
          const level = 100 + (0.45 * top) / (sum || 1);
          // A touch of grey, so near-black strips don't turn into a loud colour.
          const mix = (v: number) => Math.round((v / top) * level * 0.88 + level * 0.12);
          return sum ? `rgb(${mix(r)}, ${mix(g)}, ${mix(b)})` : fallback;
        });
        shadeCache.set(key, shades);
        if (shadeCache.size > 80) shadeCache.delete(shadeCache.keys().next().value!);
        if (alive) setGot({ key, shades });
      } catch {
        // unreadable picture: keep the fallback
      }
    };
    img.src = src;
    return () => {
      alive = false;
    };
  }, [src, n, key]); // eslint-disable-line react-hooks/exhaustive-deps
  return (src && shadeCache.get(key)) || (got?.key === key ? got.shades : null) || Array<string>(n).fill(fallback);
}
