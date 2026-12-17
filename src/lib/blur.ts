// Pre-blurred copies of artwork (tiny canvases), shared by every view that needs them.
// Live CSS blur filters on big images cost tens of milliseconds a frame; these cost nothing.

export const blurred = new Map<string, string | null>();
const blurWaiting = new Map<string, Array<() => void>>();

export function makeBlurred(src: string, kind: "fill" | "glow" | "soft", done: () => void) {
  const key = `${kind}|${src}`;
  if (blurred.has(key)) return done();
  const q = blurWaiting.get(key);
  if (q) return void q.push(done);
  blurWaiting.set(key, [done]);
  const img = new Image();
  const finish = (url: string | null) => {
    blurred.set(key, url);
    if (blurred.size > 80) blurred.delete(blurred.keys().next().value!);
    blurWaiting.get(key)?.forEach((f) => f());
    blurWaiting.delete(key);
  };
  img.onload = () => {
    try {
      const n = 64;
      const c = document.createElement("canvas");
      c.width = c.height = n;
      const ctx = c.getContext("2d")!;
      ctx.filter = kind === "fill" ? "blur(3px) saturate(1.6)" : kind === "soft" ? "blur(6px) saturate(1.6)" : "blur(4px) saturate(1.9) brightness(1.25)";
      if (kind === "fill") ctx.drawImage(img, -6, -6, n + 12, n + 12); // past the edges: no dark rim
      else if (kind === "soft") ctx.drawImage(img, 18, 18, n - 36, n - 36); // ≥ 12 px of nothing around it
      else ctx.drawImage(img, 12, 12, n - 24, n - 24); // ~8 px of nothing around the blur
      finish(c.toDataURL(kind === "fill" ? "image/jpeg" : "image/png", 0.85));
    } catch {
      finish(null);
    }
  };
  img.onerror = () => finish(null);
  img.src = src;
}


export type BlurKind = "fill" | "glow" | "soft";

/** When the browser has a spare moment (or soon, if it never does). */
export function whenIdle(fn: () => void, timeout = 800) {
  const ric = (window as Window & { requestIdleCallback?: (cb: () => void, o?: { timeout: number }) => number }).requestIdleCallback;
  if (ric) ric(fn, { timeout });
  else window.setTimeout(fn, 1);
}

/** Make every blurred copy the cover card uses, ahead of time, in idle moments. */
export function prepareBlurred(src: string | null | undefined) {
  if (!src) return;
  (["fill", "glow", "soft"] as BlurKind[]).forEach((k) => whenIdle(() => makeBlurred(src, k, () => {})));
}
