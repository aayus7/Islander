// Liquid glass, rendered on the GPU (WebGL2).
//
// Input: a live picture of the screen *behind* the panel (streamed by the backend while
// the AI panel is open). The shader then does what real glass does:
//   • refraction: near the rim the image bends inward (the glass is thicker there)
//   • chromatic dispersion: red/blue split slightly at the rim
//   • frost: a wide, smooth blur (a dual-Kawase pyramid) + saturation boost, like iOS materials
//   • tint: dark at the top for readable text, clearing to see-through glass at the bottom
//   • specular rim light: a thin bright edge, brightest where it faces the light (top-left)
// When no live picture is available (e.g. the browser preview), it falls back to CSS
// backdrop-filter, which works there because the wallpaper is part of the same page.

import { animate, motion, useMotionValue, type MotionValue } from "motion/react";
import { useEffect, useRef, useState } from "react";
import { bridge } from "../bridge";
import { appleSpring } from "../lib/springs";

/* ---------- live frames from the backend ---------- */

/** The real glass runs in the app, and on the showcase stage, which feeds it the wallpaper
 *  behind the panel the same way the app feeds it the screen (see showcase/stage.tsx). */
const live = () => bridge.isNative || (globalThis as { __stageGlass?: boolean }).__stageGlass === true;

let latest: ImageBitmap | null = null;
let version = 0;
let listening = false;
let pending: string | null = null;
let decoding = false;
let lastFrame = 0;
/** Milliseconds since the last picture arrived from the app (it sends at least one a second). */
export const glassAge = () => performance.now() - lastFrame;

function startFrames() {
  if (listening) return;
  listening = true;
  bridge.onGlassFrame((url) => {
    lastFrame = performance.now();
    pending = url;
    pump();
  });
}

async function pump() {
  if (decoding || !pending) return;
  decoding = true;
  const url = pending;
  pending = null;
  try {
    const blob = await (await fetch(url)).blob();
    const bmp = await createImageBitmap(blob);
    latest?.close();
    latest = bmp;
    version++;
  } catch {
    /* skip bad frame */
  }
  decoding = false;
  if (pending) pump();
}

export function clearGlassFrames() {
  latest?.close();
  latest = null;
  version++;
}

/* ---------- shaders ---------- */
//
// Two stages, like iOS materials:
//  1. Blur: a dual-Kawase pyramid (half → quarter → eighth size and back up). It's a true
//     wide, smooth blur, so the sharp details behind (text, dotted wallpapers) melt instead
//     of showing as repeated ghost copies, which is what a few spread-out taps produced.
//     Run once per new screen picture, not per drawn frame.
//  2. Material: the blurred picture, bent at the rim like thick glass, made richer
//     (saturation), tinted for readable text and lit with a thin specular edge.

const VERT = `#version 300 es
in vec2 a; out vec2 vUv;
void main(){ vUv = a * 0.5 + 0.5; gl_Position = vec4(a, 0.0, 1.0); }`;

// Kawase down-sample: centre + 4 diagonal taps of the larger level.
const DOWN = `#version 300 es
precision highp float;
in vec2 vUv; out vec4 o;
uniform sampler2D uTex; uniform vec2 uTexel; uniform float uOff;
void main(){
  vec2 d = uTexel * uOff;
  vec4 c = texture(uTex, vUv) * 4.0;
  c += texture(uTex, vUv - d);
  c += texture(uTex, vUv + d);
  c += texture(uTex, vUv + vec2(d.x, -d.y));
  c += texture(uTex, vUv - vec2(d.x, -d.y));
  o = c / 8.0;
}`;

// Kawase up-sample: an 8-tap tent of the smaller level.
const UP = `#version 300 es
precision highp float;
in vec2 vUv; out vec4 o;
uniform sampler2D uTex; uniform vec2 uTexel; uniform float uOff;
void main(){
  vec2 d = uTexel * uOff;
  vec4 c = texture(uTex, vUv + vec2(-d.x * 2.0, 0.0));
  c += texture(uTex, vUv + vec2(-d.x, d.y)) * 2.0;
  c += texture(uTex, vUv + vec2(0.0, d.y * 2.0));
  c += texture(uTex, vUv + vec2(d.x, d.y)) * 2.0;
  c += texture(uTex, vUv + vec2(d.x * 2.0, 0.0));
  c += texture(uTex, vUv + vec2(d.x, -d.y)) * 2.0;
  c += texture(uTex, vUv + vec2(0.0, -d.y * 2.0));
  c += texture(uTex, vUv + vec2(-d.x, -d.y)) * 2.0;
  o = c / 12.0;
}`;

const FRAG = `#version 300 es
precision highp float;
in vec2 vUv; out vec4 o;
uniform sampler2D uBlur;   // the blurred screen behind
uniform sampler2D uSharp;  // the screen behind as captured (for the blur's fade-in)
uniform vec2 uSize;        // panel size in CSS px
uniform float uRadius;     // corner radius in CSS px
uniform float uHasTex;     // 0 → no live picture yet
uniform float uAmount;     // 0..1: how far the material has come in (springs in on open)
uniform float uClearFrom;  // px from the bottom where the tint starts to clear
uniform float uTintTop;    // darkness at the top (0..1)
uniform float uTintBottom; // darkness at the very bottom (0..1)

float sdRound(vec2 p, vec2 b, float r){ vec2 q = abs(p) - b + r; return length(max(q,0.0)) + min(max(q.x,q.y),0.0) - r; }

vec3 tapB(vec2 uv){ return texture(uBlur, clamp(uv, 0.001, 0.999)).rgb; }

void main(){
  vec2 px = vec2(vUv.x, 1.0 - vUv.y) * uSize;          // top-left origin
  vec2 c = px - uSize * 0.5;
  vec2 hb = uSize * 0.5;
  float d = sdRound(c, hb, uRadius);                    // < 0 inside

  vec2 e = vec2(1.0, 0.0);
  vec2 n = normalize(vec2(
    sdRound(c + e.xy, hb, uRadius) - sdRound(c - e.xy, hb, uRadius),
    sdRound(c + e.yx, hb, uRadius) - sdRound(c - e.yx, hb, uRadius)) + 1e-5);

  // The glass shows from the bottom up, like an iOS banner: g is 0 over the dark top
  // (where text sits) and 1 along the bottom, where the panel turns to clear glass.
  float fromBottom = uSize.y - px.y;
  float g = smoothstep(uClearFrom, 0.0, fromBottom);

  // Lensing, only in the glass part: the glass is thicker toward its rim, so the picture
  // there is pulled inward, smoothly (a convex edge, no crease). Done on the blurred
  // picture, so it can't streak.
  float band = 40.0;
  float t = clamp(1.0 + d / band, 0.0, 1.0);
  float bend = t * t * (3.0 - 2.0 * t);
  bend *= bend * g;
  vec2 uv = px / uSize;
  vec2 shift = -n * bend * 48.0 / uSize * uAmount;

  vec3 col;
  if (uHasTex > 0.5) {
    // A little dispersion right at the bottom edge, as light splits in a real lens.
    vec2 disp = n * bend * 5.0 / uSize * uAmount;
    vec3 blurred = vec3(tapB(uv + shift + disp).r, tapB(uv + shift).g, tapB(uv + shift - disp).b);
    vec3 sharp = texture(uSharp, clamp(uv, 0.001, 0.999)).rgb;
    col = mix(sharp, blurred, smoothstep(0.0, 0.6, uAmount));
    // iOS-style vibrancy: richer colour, a little dimmer overall.
    float l = dot(col, vec3(0.2126, 0.7152, 0.0722));
    col = mix(vec3(l), col, mix(1.0, 1.35, uAmount));
    col = mix(col, col * 0.95 + 0.012, uAmount);
  } else {
    col = vec3(0.07);
  }

  // Tint: dark at the top for readable text, clearing toward the bottom.
  float tint = mix(uTintTop, uTintBottom, g) * mix(0.6, 1.0, uAmount);
  col = mix(col, vec3(0.0), tint);

  // Edge light: a faint thin rim all round (as before), brightening into a clear specular
  // lip along the glass bottom, strongest where the edge faces down.
  float rim = smoothstep(1.8, 0.0, abs(d + 1.0));
  float down = max(n.y, 0.0);
  col += rim * (0.07 + g * (0.22 + 0.45 * down)) * uAmount;
  float lip = smoothstep(6.0, 0.0, -d) * (1.0 - smoothstep(0.0, 0.5, -d));
  col += lip * g * (0.05 + 0.08 * down) * uAmount;
  // The bent band along the bottom is a touch brighter (thicker glass).
  col += bend * 0.05 * uAmount;

  o = vec4(col, 1.0);
}`;

function compile(gl: WebGL2RenderingContext, type: number, src: string) {
  const s = gl.createShader(type)!;
  gl.shaderSource(s, src);
  gl.compileShader(s);
  if (!gl.getShaderParameter(s, gl.COMPILE_STATUS)) throw new Error(gl.getShaderInfoLog(s) || "shader");
  return s;
}

function program(gl: WebGL2RenderingContext, frag: string) {
  const p = gl.createProgram()!;
  gl.attachShader(p, compile(gl, gl.VERTEX_SHADER, VERT));
  gl.attachShader(p, compile(gl, gl.FRAGMENT_SHADER, frag));
  gl.bindAttribLocation(p, 0, "a");
  gl.linkProgram(p);
  return p;
}

function makeTex(gl: WebGL2RenderingContext) {
  const t = gl.createTexture()!;
  gl.bindTexture(gl.TEXTURE_2D, t);
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR);
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.LINEAR);
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
  return t;
}

/** The blur pyramid: one step at half the captured picture: a light blur, like iOS 26 glass. */
const LEVELS = 1;
/** How wide the blur is, as the Kawase tap offset (light, so shapes behind still read through the glass). */
const BLUR_OFFSET = 0.6;

/* ---------- component ---------- */

interface Props {
  width: number;
  /** Live panel height/radius (spring-animated): read every frame, no re-renders. */
  height: MotionValue<number>;
  radius: MotionValue<number>;
  /** px from the bottom over which the tint clears into glass */
  clearFrom: number;
  /** Canvas is sized for this max height; the visible part follows `height`. */
  maxHeight: number;
  /** Darkness at the top and the very bottom (0 = clear glass, 1 = black). */
  tintTop: number;
  tintBottom: number;
}

/**
 * Build the glass shader once ahead of time, on a throwaway canvas, a moment after start-up.
 * The graphics driver keeps the compiled result, so the first time Search or Ask opens the
 * glass is ready on its first frame instead of stalling while the shader compiles.
 */
let warmed = false;
export function warmGlass() {
  if (warmed || !live()) return;
  warmed = true;
  try {
    const cv = document.createElement("canvas");
    cv.width = cv.height = 2;
    const gl = cv.getContext("webgl2", { premultipliedAlpha: true, antialias: false, alpha: false });
    if (!gl) return;
    for (const f of [DOWN, UP, FRAG]) {
      gl.useProgram(program(gl, f));
      gl.drawArrays(gl.TRIANGLE_STRIP, 0, 4);
    }
    gl.finish();
    gl.getExtension("WEBGL_lose_context")?.loseContext();
  } catch {
    /* nothing to warm: the panel still works, just compiles on first open */
  }
}

export function LiquidGlass({ width, height, radius, clearFrom, maxHeight, tintTop, tintBottom }: Props) {
  const canvas = useRef<HTMLCanvasElement>(null);
  const props = useRef({ width, clearFrom, tintTop, tintBottom });
  props.current = { width, clearFrom, tintTop, tintBottom };
  const native = live();
  // The material comes in with the panel, the way iOS animates a material's blur rather
  // than popping it on: a critically damped spring, response 0.42 s.
  const amount = useMotionValue(0);
  useEffect(() => {
    const a = animate(amount, 1, appleSpring(0.42, 1));
    return () => a.stop();
  }, [amount]);

  // Bumped to start over on a fresh canvas when the graphics driver took this one away (or
  // couldn't give one yet): that happens around start-up and after a driver reset, and the panel
  // used to stay without its glass from then on.
  const [round, setRound] = useState(0);
  useEffect(() => {
    if (!native) return;
    startFrames();
    const cv = canvas.current!;
    let again = 0;
    const startOver = () => {
      clearTimeout(again);
      if (round < 6) again = window.setTimeout(() => setRound((n) => n + 1), 250 * (round + 1));
    };
    const gl = cv.getContext("webgl2", { premultipliedAlpha: true, antialias: false, alpha: false });
    if (!gl) {
      startOver();
      return () => clearTimeout(again);
    }
    const opened = performance.now();
    const onLost = (e: Event) => {
      e.preventDefault();
      startOver();
    };
    cv.addEventListener("webglcontextlost", onLost);
    const pDown = program(gl, DOWN), pUp = program(gl, UP), pMain = program(gl, FRAG);
    const buf = gl.createBuffer();
    gl.bindBuffer(gl.ARRAY_BUFFER, buf);
    gl.bufferData(gl.ARRAY_BUFFER, new Float32Array([-1, -1, 1, -1, -1, 1, 1, 1]), gl.STATIC_DRAW);
    gl.enableVertexAttribArray(0);
    gl.vertexAttribPointer(0, 2, gl.FLOAT, false, 0, 0);

    const src = makeTex(gl);
    // Pyramid levels: down[i] is 1/2^(i+1) of the source; up[i] is the way back at that size.
    const down: { tex: WebGLTexture; fb: WebGLFramebuffer; w: number; h: number }[] = [];
    const up: typeof down = [];
    let srcW = 0, srcH = 0;
    const level = (w: number, h: number) => {
      const tex = makeTex(gl);
      gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA8, w, h, 0, gl.RGBA, gl.UNSIGNED_BYTE, null);
      const fb = gl.createFramebuffer()!;
      gl.bindFramebuffer(gl.FRAMEBUFFER, fb);
      gl.framebufferTexture2D(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT0, gl.TEXTURE_2D, tex, 0);
      return { tex, fb, w, h };
    };
    const freeLevels = () => {
      for (const l of [...down, ...up]) {
        gl.deleteTexture(l.tex);
        gl.deleteFramebuffer(l.fb);
      }
      down.length = up.length = 0;
    };
    const ensureLevels = (w: number, h: number) => {
      if (w === srcW && h === srcH && down.length) return;
      freeLevels();
      srcW = w;
      srcH = h;
      let lw = w, lh = h;
      for (let i = 0; i < LEVELS; i++) {
        lw = Math.max(2, lw >> 1);
        lh = Math.max(2, lh >> 1);
        down.push(level(lw, lh));
      }
      // Up-sampled results live at the sizes of the levels above (the last at full size).
      for (let i = LEVELS - 2; i >= 0; i--) up.push(level(down[i].w, down[i].h));
      up.push(level(w, h));
    };
    const U = (p: WebGLProgram, n: string) => gl.getUniformLocation(p, n);
    const dTex = U(pDown, "uTex"), dTexel = U(pDown, "uTexel"), dOff = U(pDown, "uOff");
    const uTexU = U(pUp, "uTex"), uTexel = U(pUp, "uTexel"), uOff = U(pUp, "uOff");
    const mBlur = U(pMain, "uBlur"), mSharp = U(pMain, "uSharp"), mSize = U(pMain, "uSize"), mRadius = U(pMain, "uRadius");
    const mHas = U(pMain, "uHasTex"), mAmount = U(pMain, "uAmount"), mClear = U(pMain, "uClearFrom");
    const mTop = U(pMain, "uTintTop"), mBot = U(pMain, "uTintBottom");

    const pass = (p: WebGLProgram, from: WebGLTexture, fw: number, fh: number, to: { fb: WebGLFramebuffer; w: number; h: number }, texU: WebGLUniformLocation | null, texelU: WebGLUniformLocation | null, offU: WebGLUniformLocation | null, off: number) => {
      gl.useProgram(p);
      gl.bindFramebuffer(gl.FRAMEBUFFER, to.fb);
      gl.viewport(0, 0, to.w, to.h);
      gl.activeTexture(gl.TEXTURE0);
      gl.bindTexture(gl.TEXTURE_2D, from);
      gl.uniform1i(texU, 0);
      gl.uniform2f(texelU, 1 / fw, 1 / fh);
      gl.uniform1f(offU, off);
      gl.drawArrays(gl.TRIANGLE_STRIP, 0, 4);
    };
    // Blur the current picture through the pyramid. Its result is the last up level.
    const blur = () => {
      let from = src, fw = srcW, fh = srcH;
      for (const l of down) {
        pass(pDown, from, fw, fh, l, dTex, dTexel, dOff, BLUR_OFFSET);
        from = l.tex;
        fw = l.w;
        fh = l.h;
      }
      for (const l of up) {
        pass(pUp, from, fw, fh, l, uTexU, uTexel, uOff, BLUR_OFFSET);
        from = l.tex;
        fw = l.w;
        fh = l.h;
      }
      return from;
    };

    let raf = 0;
    let seen = -1;
    let blurred: WebGLTexture | null = null;
    let lastKey = "";
    const draw = () => {
      raf = requestAnimationFrame(draw);
      const { width: w, clearFrom: cf, tintTop: tt, tintBottom: tb } = props.current;
      const h = Math.max(1, height.get());
      const r = Math.min(radius.get(), h / 2);
      const k = amount.get();
      const dpr = window.devicePixelRatio || 1;
      // No live picture yet: stay invisible (the island's own black shows) instead of
      // flashing a placeholder for the first few frames. If none comes, a dark panel it is,
      // rather than text floating over nothing.
      const vis = latest || performance.now() - opened > 500 ? "1" : "0";
      if (cv.style.opacity !== vis) cv.style.opacity = vis;
      const key = `${w}x${h}x${r}x${cf}x${dpr}x${tt}x${tb}x${k.toFixed(3)}`;
      if (key === lastKey && seen === version) return; // nothing changed: skip the GPU work
      lastKey = key;
      if (seen !== version && latest) {
        ensureLevels(latest.width, latest.height);
        gl.bindTexture(gl.TEXTURE_2D, src);
        gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, gl.RGBA, gl.UNSIGNED_BYTE, latest);
        blurred = blur();
      }
      seen = version;
      const W = Math.max(1, Math.round(w * dpr)), H = Math.max(1, Math.round(h * dpr));
      if (cv.width !== W || cv.height !== H) {
        cv.width = W;
        cv.height = H;
      }
      gl.bindFramebuffer(gl.FRAMEBUFFER, null);
      gl.viewport(0, 0, W, H);
      gl.useProgram(pMain);
      gl.activeTexture(gl.TEXTURE0);
      gl.bindTexture(gl.TEXTURE_2D, blurred ?? src);
      gl.uniform1i(mBlur, 0);
      gl.activeTexture(gl.TEXTURE1);
      gl.bindTexture(gl.TEXTURE_2D, src);
      gl.uniform1i(mSharp, 1);
      gl.uniform2f(mSize, w, h);
      gl.uniform1f(mRadius, r);
      gl.uniform1f(mHas, latest && blurred ? 1 : 0);
      gl.uniform1f(mAmount, k);
      gl.uniform1f(mClear, cf);
      gl.uniform1f(mTop, tt);
      gl.uniform1f(mBot, tb);
      gl.drawArrays(gl.TRIANGLE_STRIP, 0, 4);
    };
    draw();
    return () => {
      cancelAnimationFrame(raf);
      clearTimeout(again);
      cv.removeEventListener("webglcontextlost", onLost);
      freeLevels();
      // Hand it back: a browser only allows so many at once, and takes them back late. (Not
      // right now, though: the island is usually still shrinking.)
      window.setTimeout(() => gl.getExtension("WEBGL_lose_context")?.loseContext(), 1500);
    };
  }, [native, height, radius, amount, round]);

  void maxHeight;
  if (!native) {
    // Preview fallback: real backdrop blur over the page's wallpaper.
    return (
      <motion.div
        className="glass-fallback"
        style={{ width, height, ["--clear" as string]: `${clearFrom}px`, ["--top" as string]: tintTop, ["--bot" as string]: tintBottom }}
      />
    );
  }
  return <motion.canvas key={round} ref={canvas} className="glass-canvas" style={{ width, height }} />;
}
