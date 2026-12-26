import { } from "../lib/springs";
import { flushSync } from "react-dom";
import { whenIdle } from "../lib/blur";
import { afterCleanUp, timeOpening, useFreezeGuard, wakeUp } from "../lib/smooth";
import { AnimatePresence, animate, motion, useMotionValue, useMotionValueEvent, useTransform, type MotionValue } from "motion/react";
import { getSvgPath } from "figma-squircle";
import { useCallback, useEffect, useLayoutEffect, useRef, useState, type ReactNode } from "react";
import { bridge, type MediaAction, type MediaSession } from "../bridge";
import { useSettings } from "../lib/settings";
import type { SpringSet } from "../lib/springs";
import { ALL_MODULES, islandColor } from "../settings-types";
import { MediaCompact, MediaExpanded, MediaMinimal } from "./content";
import type { ModuleId } from "../settings-types";
import { isActive as clockActive, startClockTicker, useClock } from "../lib/timer";
import { ClockCompact, ClockMinimal, ClockPanel } from "./modules/Clock";
import { NotesPanel } from "./modules/Notes";
import { TodayPanel } from "./modules/Today";
import { WeatherPanel } from "./modules/Weather";
import { ShelfPanel, useShelf, useShelfDrop } from "./modules/Shelf";
import { ClipboardPanel, useClips } from "./modules/Clipboard";
import { StatsPanel } from "./modules/Stats";
import { ControlsPanel } from "./modules/Controls";
import { Banner, useBanners, BANNER_H, pushBanner, pushBannerNow, dismissBanner, isUrgent, setBannerShowing } from "./modules/Banners";
import { call, on, send } from "../lib/native";
import { Hud, useHud, quietHud, HUD_SIZE, MUTE_SIZE, Speaker } from "./modules/Hud";
import { DeviceActivity, PowerActivity, useActivity, DEVICE_SIZE, POWER_SIZE } from "./modules/Devices";
import { PrivacyDots } from "./modules/Privacy";
import { DownloadCompact, DownloadMinimal, DownloadsPanel, downloadsPanelHeight, useDownloads } from "./modules/Downloads";
import { INCOMING_SIZE, IncomingCard, NEARBY_H } from "./modules/Nearby";
import { useNearby } from "../lib/nearby";
import { markScrolled, tabStep } from "../lib/wheel";
import { browserName, browserOf, connectedBrowsers, storeFor } from "../lib/extension";
import { AiPanel, AI_BAR_H, type AiView } from "./AiPanel";
import { AiThinking, THINKING_SIZE } from "./AiThinking";
import { useAiSession } from "../lib/aiSession";
import { TabDock, DOCK_GAP, DOCK_H } from "./TabDock";
import { COMPACT_REC, REC_PANEL, RecCompact, RecMinimal, RecPanel } from "./modules/ScreenRec";
import { recActive, useScreenRec } from "../lib/screenrec";
import { SIDE, MediaCompactV, ClockCompactV, DownloadCompactV, HudV, RecCompactV } from "./SidePill";
import type { Dock, DockAlong } from "../settings-types";
import { pinsPageOpen } from "./modules/Controls";
import { clearGlassFrames, glassAge, LiquidGlass, warmGlass } from "./Glass";

/* ---------------- Geometry ---------------- */

export const TOP = 8; // gap from top of the screen
const BUBBLE = 37; // second-activity bubble diameter
const GAP = 10; // gap between island and bubble once separated
const STEP = GAP + BUBBLE; // from one bubble to the next
type BubbleKind = "media" | "clock" | "download" | "rec";
const SMOOTHING = 0.6; // iOS "continuous corner" smoothing

// The island is drawn inside a FIXED, integer-positioned frame. Only the clip-path
// outline animates; the content never moves while the shape morphs. (Centring
// content inside an animating width makes text snap between pixels as the spring
// settles — that was the "twitch" at the end of transitions.)
const FRAME_W = 640; // room for the widest cover card (600) plus its rim and glow on each side
const FRAME_H = 920; // tall enough for the AI panel and the cover card (a 720 px poster, with its volume row)
// The island's window (CSS px before the size scale; same as WIN_W/WIN_H in main.rs).
// The frame sits in its middle; for each dock the whole layer is shifted so the island
// hugs the matching window edge, and the window hugs that screen edge.
export const WIN_W = 740;
const WIN_H = 1000;
/** Extra room below the frame for the open island's shadow to fade out. */
const SHADOW_PAD = WIN_H - FRAME_H; // also leaves room for the tab dock under the tallest island
const FRAME_X = (WIN_W - FRAME_W) / 2;
const EDGE = 8; // gap to the screen edge it's docked on
const SIDE_M = 14; // inset at the start/end of an edge

// Collapsed live activities on the top/bottom edge: just wide enough for what they show
// (artwork + waveform is short; a download needs room for its name).
const COMPACT_MEDIA = { w: 184, h: 37, r: 18.5 };
const COMPACT_CLOCK = { w: 204, h: 37, r: 18.5 };

/** No-overshoot spring for shape changes while the island is being moved. */
const CALM = { type: "spring" as const, stiffness: 520, damping: 46, mass: 1 };
/** Picked up: a quick pop with a whisper of overshoot. */
const LIFT = { type: "spring" as const, stiffness: 430, damping: 22, mass: 0.8 };
/** Let go: one soft, critically-damped-ish glide into place (position and size together). */
const LAND = { type: "spring" as const, stiffness: 420, damping: 36, mass: 0.9, restDelta: 0.01 };
/** Carried near another edge: the island moves to where it'll sit in its window there (the app
 *  makes up for it, see run_move: W = 14), so dropping it only has to move the window. */
const CARRY = { type: "spring" as const, stiffness: 196, damping: 28, mass: 1, restDelta: 0.01 };

/** Top-left of the island inside the window for a dock (w/h = current size). */
function islandOrigin(dock: Dock, along: DockAlong, w: number, h: number, below: number, above: number) {
  const horiz = dock === "top" || dock === "bottom";
  const x = horiz
    ? along === "start"
      ? SIDE_M
      : along === "end"
        ? WIN_W - SIDE_M - w
        : (WIN_W - w) / 2
    : dock === "left"
      ? EDGE
      : WIN_W - EDGE - w;
  const total = h + below + above;
  const y = horiz
    ? dock === "top"
      ? TOP
      : WIN_H - TOP - h
    : (along === "start" ? SIDE_M : along === "end" ? WIN_H - SIDE_M - total : (WIN_H - total) / 2) + above;
  return { x, y };
}

type Mode = "idle" | "compact" | "expanded" | "ai" | "hud" | "banner" | "activity" | "incoming" | "rec";
const AI_W = 440;
type Tab = ModuleId | "downloads";
type WarmTab = Exclude<Tab, "ai">;
// Panels with canvases or many layers: kept mounted a few frames longer while warming up.
const HEAVY = new Set<string>(["media", "weather", "controls", "today", "dock", "ai", "think"]);

interface Size { w: number; h: number; r: number }

// Idle look: a waterdrop notch attached to the top edge (default), a floating dot, or the pill.
const IDLE: Record<"notch" | "dot" | "pill", Size> = {
  notch: { w: 4, h: 4, r: 2 }, // the pill grows from a tiny seed inside the drop
  dot: { w: 22, h: 22, r: 11 },
  pill: { w: 126, h: 37, r: 18.5 },
};
// Waterdrop notch, traced from a reference: half-width 33 px at the screen edge,
// 15 px deep. Points are (x, y) on the right half; the left half is mirrored.
const DROP_W = 66;
const DROP_D = 16;

const SIZES: Record<"idle" | "compact" | "banner", Size> & Record<Exclude<Tab, "ai">, Size> = {
  idle: IDLE.pill,
  compact: { w: 250, h: 37, r: 18.5 },
  banner: { w: 372, h: BANNER_H, r: 38 },
  media: { w: 372, h: 192, r: 46 },
  today: { w: 372, h: 198, r: 44 },
  weather: { w: 372, h: 330, r: 44 },
  clock: { w: 372, h: 190, r: 44 },
  notes: { w: 372, h: 230, r: 44 },
  shelf: { w: 372, h: 194, r: 44 },
  clipboard: { w: 372, h: 250, r: 44 },
  stats: { w: 372, h: 230, r: 44 },
  controls: { w: 372, h: 228, r: 44 },
  downloads: { w: 372, h: 200, r: 44 }, // height follows the number of downloads
};

/** Squircle outline, horizontally centred in the frame. A true capsule when r = h/2. */
function islandPath(w: number, h: number, r: number) {
  const rr = Math.max(0, Math.min(r, h / 2, w / 2));
  const d = getSvgPath({ width: w, height: h, cornerRadius: rr, cornerSmoothing: SMOOTHING, preserveSmoothing: true });
  const dx = (FRAME_W - w) / 2;
  // figma-squircle only uses absolute coords in M/L commands; shift those. It also writes
  // relative arcs as "-${n}", so a value that goes negative mid-spring would read "--n",
  // which Chromium rejects (that frame's outline is dropped): a double minus is a plus.
  return d
    .replace(/--/g, "")
    .replace(/([ML]) (-?[\d.]+) (-?[\d.]+)/g, (_, c, x, y) => `${c} ${(+x + dx).toFixed(3)} ${y}`);
}

/**
 * Lets the wheel scroll whatever scrollable list it's over. Vertical wheels also
 * scroll horizontal strips (the shelf), like a trackpad would. Returns true if
 * the event was used for scrolling (or the pointer is in a list that can scroll
 * that way).
 */
function scrollInside(e: React.WheelEvent): boolean {
  // Over a page's tab zone (Weather's hero) the wheel is for tabs.
  if ((e.nativeEvent as WheelEvent & { islandTabZone?: boolean }).islandTabZone) return false;
  // The smooth scroller already took this wheel for a list.
  if (e.nativeEvent.defaultPrevented) return true;
  const dy = e.deltaY;
  const dx = e.deltaX;
  let el = e.target as HTMLElement | null;
  while (el && el !== e.currentTarget) {
    const cs = getComputedStyle(el);
    const canY = /(auto|scroll)/.test(cs.overflowY) && el.scrollHeight > el.clientHeight + 1;
    const canX = /(auto|scroll)/.test(cs.overflowX) && el.scrollWidth > el.clientWidth + 1;
    if (canY && Math.abs(dy) >= Math.abs(dx)) {
      const room = dy > 0 ? el.scrollHeight - el.clientHeight - el.scrollTop : el.scrollTop;
      if (room > 1) return true; // the browser scrolls it
    }
    if (canX) {
      const d = Math.abs(dx) > Math.abs(dy) ? dx : dy;
      const room = d > 0 ? el.scrollWidth - el.clientWidth - el.scrollLeft : el.scrollLeft;
      if (room > 1) return true; // smoothScroll glides it
    }
    el = el.parentElement;
  }
  return false;
}

/* ---------------- Component ---------------- */

interface Props {
  session: MediaSession | null;
  sessions: MediaSession[];
  onCommand(id: string, a: MediaAction): void;
  onSelect(id: string): void;
}

/** The scale the island is drawn at: the Size setting × fitting to the current screen.
 *  The app works it out per display and says when it changes (moving to another screen). */
function useIslandScale(fallback: number): number {
  const [k, setK] = useState<number | null>(null);
  useEffect(() => {
    let live = true;
    call<number>("island_scale_now", undefined, fallback).then((v) => live && typeof v === "number" && setK(v)).catch(() => {});
    const off = on<number>("island://scale", (v) => setK(v));
    return () => {
      live = false;
      off();
    };
  }, []); // eslint-disable-line react-hooks/exhaustive-deps
  return bridge.isNative ? (k ?? fallback) : fallback;
}

export function Island({ session, sessions, onCommand, onSelect }: Props) {
  const { springs, settings, update } = useSettings();
  const { pinned, expandOnHover } = settings;
  // Size setting × fit-to-screen for the display the island is on (worked out by the app).
  const sizeScale = useIslandScale(settings.sizeScale);
  // Your order (rearranged by dragging icons in the tab dock).
  const SAVED: Tab[] = settings.modules?.length ? settings.modules.filter((id) => ALL_MODULES.some((m) => m.id === id)) : ["ai", "media"];
  // While something downloads (or just finished), a Downloads page comes first.
  const { active: downloads, items: dlItems } = useDownloads();
  const TABS: Tab[] = dlItems.length ? ["downloads", ...SAVED] : SAVED;
  useEffect(startClockTicker, []);
  const clockState = useClock();
  const timerLive = clockActive(clockState);
  const banners = useBanners();
  const banner = banners[0] ?? null;
  const shelfCount = useShelf().length;
  // Someone nearby wants to send files: the island opens to ask (oldest request first).
  const incomingReq = useNearby().incoming[0] ?? null;
  const clipCount = useClips().length;
  const downloading = downloads.length > 0;
  const hud = useHud();
  const activity = useActivity();
  const fill = islandColor(settings);
  const solid = settings.transparency === 0;

  /* ---- hover / click to expand ---- */
  const [hover, setHover] = useState(false);
  const [clickOpen, setClickOpen] = useState(false);
  // Press and hold the island to lift it, then slide it along the top: it snaps to the
  // top-left corner, the centre or the top-right corner (also in the right-click menu).
  const [lifted, setLifted] = useState(false);
  /** Let go: the island is gliding into its spot (it settles back to its normal size
   *  together with that glide, not after it). */
  const [dropping, setDropping] = useState(false);
  /** Finger down on the island (a click, or the start of a hold). */
  const [pressing, setPressing] = useState(false);
  const pinRef = useRef<() => void>(() => {});
  const dragOnRef = useRef(false);
  /** True from the moment a hold picks the island up until it's been dropped. */
  const pickupRef = useRef(false);
  const aiStickyRef = useRef(false);
  // While moving: the edge under the cursor (the island previews its shape for it).
  const [preview, setPreview] = useState<{ dock: Dock; along: DockAlong } | null>(null);
  useEffect(() => {
    const a = on("move://begin", () => {
      pickupRef.current = true;
      if (!dragOnRef.current) pinRef.current(); // started from the menu / Settings
      setLifted(true);
    });
    const b = on<{ dock: Dock; along: DockAlong }>("move://zone", setPreview);
    const c = on("move://end", () => {
      setPreview(null);
      clearTimeout(hoverTimer.current);
      setHover(false);
      swallowClick.current = true;
      setTimeout(() => {
        setLifted(false);
        setDropping(false);
        swallowClick.current = false;
        pickupRef.current = false;
        // Picked up from Search or Ask: give it the keyboard back so you can keep typing.
        if (aiStickyRef.current) bridge.aiFocus(true);
      }, 160);
    });
    return () => {
      a();
      b();
      c();
    };
  }, []);
  const dock: Dock = preview?.dock ?? settings.dock ?? "top";
  const along: DockAlong = preview?.along ?? settings.dockAlong ?? "center";
  const side = dock === "left" || dock === "right";
  const hoverTimer = useRef<number>(0);
  const setHoverDelayed = useCallback((v: boolean) => {
    clearTimeout(hoverTimer.current);
    hoverTimer.current = window.setTimeout(() => {
      setHover(v);
      if (!v) setClickOpen(false);
    }, v ? 45 : 200); // open almost at once; a short grace before closing so passing edges don't flicker
  }, []);
  useEffect(() => bridge.onHover(setHoverDelayed), [setHoverDelayed]);

  const [mediaExtra, setMediaExtra] = useState(0);
  const [mediaW, setMediaW] = useState<number | null>(null); // cover card around a narrow poster
  const [controlsExtra, setControlsExtra] = useState(0);

  /* ---- swipe up (drag the island upwards) to dismiss, like iOS ---- */
  const swipe = useRef<{ y: number; t: number } | null>(null);

  /* ---- AI panel ("Search or Ask") ----
   * Shown as the third tab, or "sticky" (stays open, owns the keyboard) once opened by
   * the hotkey / menu or clicked into. Sticky closes with Esc, a click away, or app switch. */
  const [aiSticky, setAiSticky] = useState(false);
  aiStickyRef.current = aiSticky;
  const [aiH, setAiH] = useState(AI_BAR_H);
  const [aiView, setAiView] = useState<AiView>("search");
  const onAiShape = useCallback((hh: number, v: AiView) => {
    setAiH(hh);
    setAiView(v);
  }, []);
  const activateAi = useCallback(() => {
    setAiSticky(true);
    bridge.aiFocus(true);
  }, []);
  useEffect(() => bridge.onAiOpen(() => {
    setAiSticky(true);
    setTab("ai");
  }), []);
  const closeAi = useCallback(() => {
    setAiSticky(false);
    bridge.aiFocus(false);
    bridge.glassStop();
    clearGlassFrames();
    setHover(false);
  }, []);
  useEffect(() => {
    if (!aiSticky || !bridge.isNative) return;
    // Click into another app → close, like Spotlight/Siri. Not while the island is being
    // picked up and moved: showing the drop zones takes focus for a moment, and closing
    // then collapsed the island in your hand.
    const onBlur = () => {
      if (pickupRef.current) return;
      closeAi();
    };
    window.addEventListener("blur", onBlur);
    return () => window.removeEventListener("blur", onBlur);
  }, [aiSticky, closeAi]);

  /* Pointing at a notification banner is to click it, not to open the island: while the cursor
   * arrived on a banner, the island keeps showing the banner (and doesn't open on whatever tab was
   * last used, e.g. Search or Ask) until the cursor leaves. */
  // Decided in render (not an effect) so the island never flashes open for a frame first.
  const bannerHover = useRef({ hover: false, on: false });
  if (bannerHover.current.hover !== hover) bannerHover.current = { hover, on: hover && !!banner };
  const onBanner = bannerHover.current.on;
  // Ghost open: at launch the island opens and closes once before it's shown, so its real
  // first opening (the shape morph, the dock, the springs, the media panel) isn't the first
  // time Chrome ever draws or runs any of it. It fades in once that's done (~1.5 s).
  const [ghost, setGhost] = useState(false);
  const ghostOn = bridge.isNative || (typeof location !== "undefined" && location.search.includes("ghost"));
  const [ghostHidden, setGhostHidden] = useState(ghostOn);
  const ghostRef = useRef(false);
  ghostRef.current = ghost || ghostHidden;
  const expanded = !lifted && !onBanner && (pinned || ghost || (expandOnHover ? hover : clickOpen && hover));

  /* ---- warm-up ----
   * WebView2 starts cold: the first time a panel mounts it parses/JITs its code, decodes images,
   * rasterises fonts and compiles the GPU shaders for blur/backdrop filters. Doing all that on the
   * first hover made the first open stutter. Right after launch we mount every panel once in an
   * invisible layer (one per frame or two), run the same blur/scale entrance on it, then drop it,
   * so the real first hover is as smooth as the hundredth. A real hover cancels it immediately. */
  const [warmTab, setWarmTab] = useState<WarmTab | "dock" | "cover" | "ai" | "think" | null>(null);
  const warmAiH = useMotionValue(AI_BAR_H);
  const warmAiR = useMotionValue(AI_BAR_H / 2);
  const warmDone = useRef(false);
  const warmDockTop = useMotionValue(0);
  // Music warmed with real artwork yet? (At launch nothing may be playing; then it's warmed
  // again the first time something plays, while the island is still closed.)
  const warmedArt = useRef(false);
  const [warmIdle, setWarmIdle] = useState(false); // the launch warm-up is over
  // The ghost run itself (native app only; the preview just shows the island).
  useEffect(() => {
    if (!ghostOn) return;
    let dead = false;
    (async () => {
      await Promise.race([document.fonts?.ready, frames(20)]);
      await frames(6);
      if (dead) return;
      setGhost(true);
      await frames(30); // open and settle
      // Then swipe through every tab, there and back, the way you would by hand: each
      // switch runs the real morph between sizes and the real panel entrance once. This is
      // what made everything smooth after a manual swipe-through; now it happens unseen.
      // Search or Ask included: with nothing playing it's the page the first hover opens on.
      const tabs = tabsRef.current;
      const start = tabRef.current;
      ghostStart.current = start;
      for (const t of tabs) {
        if (dead || !ghostRef.current) return;
        setDir(1);
        setTab(t);
        await frames(t === "ai" ? 30 : 10); // its glass needs a few captured frames
      }
      if (dead || !ghostRef.current) return;
      // The cover card too, in the real island at its real size (the island grows around
      // it): open it, let it settle, and go back. Only if something is playing with a cover.
      if (tabsRef.current.includes("media") && sessionRef.current?.artwork) {
        setDir(-1);
        setTab("media");
        await frames(14);
        if (dead || !ghostRef.current) return;
        window.dispatchEvent(new CustomEvent("island:ghost-cover", { detail: "open" }));
        await frames(50);
        window.dispatchEvent(new CustomEvent("island:ghost-cover", { detail: "back" }));
        await frames(36);
        if (dead || !ghostRef.current) return;
      }
      setTab(start);
      await frames(12);
      setGhost(false);
      await frames(36); // close and settle
      if (!dead) setGhostHidden(false);
    })();
    // Never leave it invisible, whatever happens.
    const safety = window.setTimeout(() => {
      setGhost(false);
      setGhostHidden(false);
    }, 12000);
    return () => {
      dead = true;
      clearTimeout(safety);
    };
  }, []); // eslint-disable-line react-hooks/exhaustive-deps
  // A real hover ends it at once (back on the tab it would have opened on).
  const ghostStart = useRef<Tab | null>(null);
  useEffect(() => {
    if (hover && ghostRef.current) {
      setGhost(false);
      setGhostHidden(false);
      if (ghostStart.current) setTab(ghostStart.current);
      window.dispatchEvent(new CustomEvent("island:ghost-cover", { detail: "back" }));
    }
  }, [hover]); // eslint-disable-line react-hooks/exhaustive-deps

  const frames = (n: number) =>
    new Promise<void>((res) => {
      const t = window.setTimeout(res, 60 * n); // rAF can be throttled while the window is untouched
      const step = (k: number) => (k <= 0 ? (clearTimeout(t), res()) : requestAnimationFrame(() => step(k - 1)));
      step(n);
    });
  // Each warm-up step starts in a quiet moment, so it never competes with launch work.
  const idle = () => new Promise<void>((res) => whenIdle(res, 400));
  useEffect(() => {
    if (!expanded || ghostRef.current) return;
    setWarmTab(null);
    warmDone.current = true;
    setWarmIdle(true);
  }, [expanded]);
  const hasArt = !!session?.artwork;
  useEffect(() => {
    if (!hasArt || !warmIdle || warmedArt.current) return;
    let dead = false;
    warmedArt.current = true;
    (async () => {
      await frames(20);
      for (const t of ["media", "cover"] as const) {
        await idle();
        if (dead) return;
        setWarmTab(t);
        await frames(t === "cover" ? 70 : 4);
      }
      if (!dead) setWarmTab(null);
    })();
    return () => {
      dead = true;
      setWarmTab(null);
    };
  }, [hasArt, warmIdle]); // eslint-disable-line react-hooks/exhaustive-deps
  useEffect(() => {
    let dead = false;
    (async () => {
      await Promise.race([document.fonts?.ready, frames(30)]);
      await frames(20); // let launch work settle first
      // The warm layer isn't there while the island is open, so not during the rehearsal.
      while (ghostRef.current && !dead) await frames(10);
      // JIT the squircle maths the expand animation runs every frame.
      for (let i = 0; i < 160; i++) islandPath(120 + i * 1.6, 37 + i, 18 + i * 0.16);
      // Search or Ask is warmed inactive (it only takes the keyboard once it's really open),
      // with its glass canvas, so hovering onto it the first time doesn't hitch.
      const order: (WarmTab | "dock" | "cover" | "ai" | "think")[] = ["media", ...TABS.filter((t): t is WarmTab => t !== "media" && t !== "ai"), "ai", "think", "dock"];
      if (session?.artwork) order.splice(1, 0, "cover");
      for (const t of order) {
        if (dead || warmDone.current) return;
        await idle();
        if (dead || warmDone.current) return;
        setWarmTab(t);
        await frames(t === "cover" ? 70 : HEAVY.has(t) ? 6 : 3);
      }
      if (session?.artwork) warmedArt.current = true;
      warmDone.current = true;
      if (!dead) {
        setWarmTab(null);
        setWarmIdle(true);
      }
    })();
    return () => {
      dead = true;
    };
  }, []); // eslint-disable-line react-hooks/exhaustive-deps

  // Warm again, unseen, one page per quiet moment, stopping the moment you open the island:
  //  · all pages shortly after the PC has started (the first time ran while everything else
  //    was starting too), and after a long time hidden behind a fullscreen app;
  //  · just the page it would open on after the browser has cleaned up its memory. That
  //    clean-up throws away what earlier openings had tuned, so the next one ran slow again,
  //    and it happens precisely while the island sits unused.
  const expandedRef = useRef(expanded);
  expandedRef.current = expanded;
  const rewarming = useRef(false);
  useEffect(() => {
    let dead = false;
    const busy = () => dead || expandedRef.current || aiStickyRef.current || ghostRef.current || pickupRef.current || document.hidden;
    const rewarm = async (all: boolean) => {
      if (rewarming.current || busy()) return;
      rewarming.current = true;
      const has = (t: Tab) => tabsRef.current.includes(t);
      const first = sessionRef.current?.playing && has("media") ? "media" : has("ai") ? "ai" : "media";
      const pages: (WarmTab | "dock" | "cover" | "ai" | "think")[] = all
        ? ["media", "ai", "think", "dock", ...tabsRef.current.filter((t): t is WarmTab => t !== "media" && t !== "ai")]
        : [first, "dock"];
      for (const t of pages) {
        await idle();
        if (busy()) break;
        setWarmTab(t);
        await frames(HEAVY.has(t) ? 6 : 3);
      }
      if (!dead) setWarmTab(null);
      rewarming.current = false;
    };
    const offs = [
      on("island://near", wakeUp),
      on("island://rewarm", () => void rewarm(true)),
      afterCleanUp(() => void rewarm(false)),
    ];
    return () => {
      dead = true;
      offs.forEach((f) => f());
    };
  }, []); // eslint-disable-line react-hooks/exhaustive-deps
  useEffect(() => {
    if (expanded && !ghostRef.current) return timeOpening(() => tabRef.current);
  }, [expanded]);

  /* ---- tabs (scroll to switch) ---- */
  const [tab, setTab] = useState<Tab>("media");
  // Volume changes made while the island is open (the Controls slider, or keys
  // while you're looking at it) don't pop a HUD afterwards.
  const quietHere = expanded && tab === "controls";
  useEffect(() => {
    quietHud(quietHere ? Infinity : 0);
  }, [quietHere]);
  useEffect(() => {
    if (!expanded) quietHud(450); // and drop anything queued while it was open
  }, [expanded]);
  const [dir, setDir] = useState(1);
  const lastWheel = useRef(0);
  const listWheel = useRef(0);
  /* Picking a tab resizes the island, which can slide the dock out from under the cursor
   * (a shorter tab pulls it up). Without this the island closed the moment you picked a
   * shorter tab. Keep it open until the cursor clearly moves on (or 5 s pass). For the
   * first moment it stays open whatever the cursor does, so there's time to reach the
   * island in its new size. */
  const TAB_PICK_GRACE = 1200; // ms
  const tabPickHold = useRef<{ x: number; y: number; timer: number; at: number } | null>(null);
  const lastPress = useRef({ x: 0, y: 0 });
  const releaseTabPickHold = useCallback(() => {
    const h = tabPickHold.current;
    if (!h) return;
    window.clearTimeout(h.timer);
    tabPickHold.current = null;
    // Search or Ask keeps its own hold while you type in it: leave that alone.
    if (!aiStickyRef.current) bridge.setHold(false);
  }, []);
  const holdAfterTabPick = () => {
    if (tabPickHold.current) window.clearTimeout(tabPickHold.current.timer);
    bridge.setHold(true);
    tabPickHold.current = { ...lastPress.current, timer: window.setTimeout(releaseTabPickHold, 5000), at: Date.now() };
  };
  useEffect(() => {
    const down = (e: PointerEvent) => (lastPress.current = { x: e.screenX, y: e.screenY });
    const move = (e: PointerEvent) => {
      const h = tabPickHold.current;
      if (h && Date.now() - h.at > TAB_PICK_GRACE && Math.hypot(e.screenX - h.x, e.screenY - h.y) > 48) releaseTabPickHold();
    };
    window.addEventListener("pointerdown", down, true);
    window.addEventListener("pointermove", move, true);
    return () => {
      window.removeEventListener("pointerdown", down, true);
      window.removeEventListener("pointermove", move, true);
    };
  }, [releaseTabPickHold]);
  /** One tab left/right per gesture: a wheel spin or a touchpad swipe (momentum included). */
  const flickTab = (e: React.WheelEvent | WheelEvent) => {
    const d = tabStep(e);
    if (!d) return;
    lastWheel.current = performance.now();
    if (aiSticky) {
      // Scrolling away from Search or Ask: let go of the keyboard and switch tabs.
      setAiSticky(false);
      bridge.aiFocus(false);
      bridge.glassStop();
      setHover(true);
    }
    const next = TABS[TABS.indexOf(tab) + d];
    if (next) {
      setDir(d);
      setTab(next);
    }
  };
  const onWheel = (e: React.WheelEvent) => {
    if (!expanded && !aiSticky) return;
    // Shift+wheel always changes tabs, even over a list (Weather, Clipboard…).
    if (e.shiftKey) {
      flickTab(e);
      return;
    }
    // Lists (clipboard, shelf, Wi-Fi…) scroll first; only at their ends — and only
    // with a fresh flick, not the tail of a scroll — does the wheel change tabs.
    if (scrollInside(e)) {
      markScrolled(e);
      listWheel.current = performance.now();
      return;
    }
    if (performance.now() - listWheel.current < 450) {
      listWheel.current = performance.now();
      return;
    }
    flickTab(e);
  };
  const tabLock = useRef(0);
  const sessionRef = useRef(session);
  sessionRef.current = session;
  const tabsRef = useRef<Tab[]>([]);
  tabsRef.current = TABS;
  const tabRef = useRef(tab);
  tabRef.current = tab;
  // A disabled tab can't stay selected.
  useEffect(() => {
    if (!TABS.includes(tab)) setTab(TABS[0]);
  }, [TABS.join(), tab]); // eslint-disable-line react-hooks/exhaustive-deps
  // Other parts of the UI can jump to a tab ("Up Next" → To-Do, etc.).
  useEffect(() => {
    const go = (e: Event) => {
      const t = (e as CustomEvent<Tab>).detail;
      if (TABS.includes(t)) {
        setDir(TABS.indexOf(t) > TABS.indexOf(tab) ? 1 : -1);
        setTab(t);
        setClickOpen(true);
        setHover(true);
        tabLock.current = Date.now(); // don't let the "default tab on open" logic override this
      }
    };
    window.addEventListener("island:goto", go);
    return () => window.removeEventListener("island:goto", go);
  });

  // Files dragged onto the island open the shelf.
  // Files dragged onto the island always open the Shelf (unless the Controls tab's
  // Pinned page is open — then the drop pins them to the launcher instead).
  const dragging = useShelfDrop(() => {
    bridge.log(`drag enter: tab=${tabRef.current} pinsOpen=${pinsPageOpen()} expanded=${expanded}`);
    if (TABS.includes("shelf") && !(tabRef.current === "controls" && pinsPageOpen())) {
      tabLock.current = Date.now();
      setDir(TABS.indexOf("shelf") > TABS.indexOf(tabRef.current) ? 1 : -1);
      setTab("shelf");
    }
    setHover(true);
  });

  // What the collapsed island shows: media first (like iOS), otherwise a running timer.
  // Picking a paused source in the open island is just for a look: once it closes,
  // the island goes back to whatever is actually playing (like iOS).
  const playingElsewhere = !session?.playing ? sessions.find((x) => x.playing) : undefined;
  useEffect(() => {
    if (!expanded && playingElsewhere) onSelect(playingElsewhere.id);
  }, [expanded, playingElsewhere?.id]); // eslint-disable-line react-hooks/exhaustive-deps
  // A screen recording (or its countdown) outranks everything else in the collapsed island.
  const rec = useScreenRec();
  const recOn = recActive(rec);
  // While recording, hovering shows Pause / Stop; picking a tab in the dock shows that tab
  // instead until the island closes again.
  const [recBrowse, setRecBrowse] = useState(false);
  useEffect(() => {
    if (!expanded) setRecBrowse(false);
  }, [expanded]);
  // Recording while music plays: the music keeps the island and the recording buds off into
  // the bubble (a breathing red dot). The countdown still takes the whole island.
  const recBubble = recOn && !!session?.playing && rec.phase !== "countdown" && rec.phase !== "starting";
  // Clicking that bubble opens the recording's Pause / Stop card.
  const [recCard, setRecCard] = useState(false);
  useEffect(() => {
    if (!expanded) setRecCard(false);
  }, [expanded]);
  const primary: "rec" | "media" | "clock" | "download" | null = recOn && !recBubble ? "rec" : session?.playing ? "media" : timerLive ? "clock" : downloading ? "download" : null;
  // Opening the island: Media if something is playing, otherwise straight to AI. It opens on
  // what the collapsed island was showing: music stays music even while a download runs in
  // the side bubble (the bubble opens Downloads).
  // Decided while rendering, before anything is drawn. As an effect it came one render late:
  // the page left over from last time (on the first opening after starting the PC: Music) was
  // built in full and thrown away again in the middle of the opening animation.
  // (A ref, not state: state would render the whole island twice on every opening.)
  const wasExpanded = useRef(false);
  if (wasExpanded.current !== expanded) {
    wasExpanded.current = expanded;
    if (expanded && !aiSticky && Date.now() - tabLock.current > 600) {
      const has = (t: Tab) => TABS.includes(t);
      const pick: Tab =
        primary === "media" && has("media") ? "media"
        : primary === "clock" && has("clock") ? "clock"
        : has("downloads") ? "downloads"
        : session?.playing && has("media") ? "media"
        : timerLive && has("clock") ? "clock"
        : has("ai") ? "ai"
        : TABS[0];
      if (pick !== tab) setTab(pick);
    }
  }
  const mode: Mode =
    banner?.id === "island-hidden"
      ? "banner"
    : // A timer or focus alarm shows over everything, even Search or Ask while it answers
      // (the answer keeps coming in underneath and is there again after the alert).
      isUrgent(banner) && !dragging
      ? "banner"
    : aiSticky
      ? "ai"
      : incomingReq && !dragging
        ? "incoming"
      : recOn && expanded && !dragging && !recBrowse && (!recBubble || recCard)
        ? "rec"
      : expanded && tab === "ai"
        ? "ai"
      : expanded || dragging
        ? "expanded"
        : banner
          ? "banner"
          : hud
            ? "hud"
            : activity
              ? "activity"
              : primary
                ? "compact"
                : "idle";

  // Volume keys while the media page is open: the island grows a volume row underneath
  // instead of swapping to the HUD pill (useHud clears it again after a moment).
  const mediaVol = mode === "expanded" && tab === "media" && hud && (hud.kind === "volume" || hud.kind === "mute") ? hud : null;

  // Banners only count down while they're actually on screen.
  useEffect(() => setBannerShowing(mode === "banner"), [mode]);

  // While Gemini thinks, the island shrinks to just the glowing dot spinner, then
  // springs open again when the answer starts arriving.
  const { status: aiStatus, voice: aiVoice } = useAiSession();
  // Turning speech into text looks exactly like thinking: the island shrinks to its circle.
  const aiThinking = mode === "ai" && (aiStatus === "thinking" || aiVoice === "transcribing");

  // A new version is downloaded and waiting: ask (every launch, and again every few hours).
  useEffect(
    () =>
      on<{ version: string }>("update://ready", ({ version }) =>
        pushBannerNow({
          id: `update-${version}`,
          app: "Software Update",
          title: `Islander ${version} is ready`,
          body: "Click to restart and update",
          icon: null,
          glyph: "update",
          tint: "#1c1c1e",
          action: "update",
          ttl: 30000,
        }),
      ),
    [],
  );

  // Hidden from the shortcut or the menu: before it goes, say how to bring it back.
  useEffect(() => {
    const offs = [
      on<string>("island://hiding", (hotkey) =>
        pushBannerNow({
          id: "island-hidden",
          app: "Islander",
          title: "Island hidden",
          body: hotkey ? `Press ${hotkey.replace(/\+/g, " + ")} to bring it back` : "Open Islander from the Start menu to bring it back",
          icon: null,
          glyph: "hidden",
          tint: "#3a3a3c",
          ttl: 2400,
        }),
      ),
      on<boolean>("island://hidden", (hidden) => {
        if (!hidden) dismissBanner("island-hidden");
      }),
    ];
    return () => offs.forEach((f) => f());
  }, []);

  /* ---- other live activities → up to two side bubbles ---- */
  const otherMedia = sessions.find((s) => s.playing && s.id !== session?.id) ?? null;
  // Everything live that the island itself isn't showing, most important first.
  const waiting: BubbleKind[] = [];
  if (recBubble) waiting.push("rec");
  if (timerLive && primary !== "clock") waiting.push("clock");
  if (downloading && primary !== "download") waiting.push("download");
  if (otherMedia) waiting.push("media");
  // The first bubble goes on the right, the second on the left. Whatever is already out keeps
  // its place when another one joins (starting a recording doesn't move the timer), and when
  // the right one ends the left one takes over its spot.
  const slots = useRef<BubbleKind[]>([]);
  const want = waiting.slice(0, 2);
  slots.current = [...slots.current.filter((k) => want.includes(k)), ...want.filter((k) => !slots.current.includes(k))];
  const kind1 = slots.current[0] ?? null;
  const kind2 = slots.current[1] ?? null;
  // On a side edge the bubbles sit under and over the slim pill instead of beside it.
  const split = mode === "compact" && !!kind1 && !lifted;
  const split2 = split && !!kind2;
  const bubbleCount = split2 ? 2 : split ? 1 : 0;
  const dockOn = (expanded || aiSticky) && TABS.length > 1;

  /* ---- shape springs ---- */
  // The waterdrop notch only exists on the top edge; elsewhere the idle island is a pill.
  const idleStyle = IDLE[settings.idleStyle] ? (settings.idleStyle === "notch" && dock !== "top" ? "pill" : settings.idleStyle) : "notch";
  // Auto-hide: when idle, the island tucks fully into the top edge until the cursor touches it.
  const tucked = !!settings.autoHide && dock === "top" && mode === "idle" && !hover && !lifted;
  // On the left/right edge the collapsed forms stand upright.
  const vertical = side && (mode === "idle" || mode === "compact" || (mode === "hud" && (hud?.kind === "volume" || hud?.kind === "brightness")));
  const target: Size =
    mode === "ai"
      ? aiThinking
        ? THINKING_SIZE
        : { w: AI_W, h: aiH, r: aiView === "search" ? aiH / 2 : 40 }
      : mode === "expanded"
        ? tab === "media"
          ? { ...SIZES.media, w: mediaW ?? SIZES.media.w, h: SIZES.media.h + mediaExtra + (mediaVol ? MEDIA_VOL_H : 0) }
          : tab === "controls"
            ? { ...SIZES.controls, h: SIZES.controls.h + controlsExtra }
          : tab === "shelf"
            ? // Compact while empty; full height once there's something on it (or a drag is over it).
              // Nearby sharing adds the row of devices underneath.
              { ...SIZES.shelf, h: (shelfCount || dragging ? SIZES.shelf.h : 126) + (settings.nearbySharing !== false ? NEARBY_H : 0) }
            : tab === "clipboard"
              ? // Grows with the list: header + 44 px per row, up to four rows (then it scrolls).
                { ...SIZES.clipboard, h: Math.min(SIZES.clipboard.h, Math.max(126, 68 + 44 * (settings.clipboardHistory ? clipCount : 0))) }
              : tab === "downloads"
                ? { ...SIZES.downloads, h: downloadsPanelHeight(dlItems.length) }
                : SIZES[tab as Exclude<Tab, "ai">] ?? SIZES.today
        : mode === "incoming"
          ? INCOMING_SIZE
        : mode === "rec"
          ? REC_PANEL
        : mode === "banner"
          ? SIZES.banner
          : mode === "activity"
            ? activity?.kind === "device"
              ? DEVICE_SIZE
              : POWER_SIZE
          : mode === "hud"
            ? vertical
              ? SIDE.hud
              : hud?.kind === "mute"
                ? MUTE_SIZE
                : HUD_SIZE
            : mode === "idle"
              ? tucked
                ? { w: IDLE[idleStyle].w, h: 0, r: 0 }
                : vertical && idleStyle === "pill"
                  ? SIDE.pill
                  : IDLE[idleStyle]
              : vertical
                ? SIDE.compact
                : primary === "rec"
                  ? COMPACT_REC
                  : primary === "media"
                  ? COMPACT_MEDIA
                  : primary === "clock"
                    ? COMPACT_CLOCK
                    : SIZES.compact;
  const attached = mode === "idle" && idleStyle === "notch" && !tucked && dock === "top";
  const movingRef = useRef(false);
  movingRef.current = lifted;
  const w = useMotionValue(target.w);
  const h = useMotionValue(target.h);
  const r = useMotionValue(target.r);
  const prevArea = useRef(target.w * target.h);
  // The spring for this change of shape; everything that moves along with it uses the same.
  const shapeSpring = useRef(springs.expand);
  if (movingRef.current) shapeSpring.current = CALM as typeof springs.expand;
  else if (target.w * target.h !== prevArea.current) shapeSpring.current = target.w * target.h > prevArea.current ? springs.expand : springs.collapse;

  useEffect(() => {
    const area = target.w * target.h;
    // While it's held/moved, shape changes glide without any bounce (a bouncing shape
    // under your cursor reads as a glitch); otherwise the usual springs.
    const sp = shapeSpring.current;
    prevArea.current = area;
    // animate() on a moving value keeps its velocity → smooth retargeting.
    animate(w, target.w, sp);
    animate(h, target.h, sp);
    animate(r, target.r, sp);
  }, [target.w, target.h, target.r, springs, w, h, r]);
  const shapeGoal = useRef(target);
  shapeGoal.current = target;
  useFreezeGuard([w, h, r], (from, speed) => {
    const g = shapeGoal.current;
    [w, h, r].forEach((mv, i) => {
      mv.jump(from[i]);
      animate(mv, [g.w, g.h, g.r][i], { ...shapeSpring.current, velocity: speed[i] });
    });
  });

  const clip = useTransform(() => `path('${islandPath(w.get(), h.get(), r.get())}')`);
  const rimPath = useTransform(() => islandPath(w.get(), h.get(), r.get()));
  // A little longer than the island so the shadow falls more below it.

  /* ---- the hairline rim: grey by default, tinted by what the island is doing ---- */
  const rimColor =
    (mode === "compact" || mode === "rec") && primary === "rec"
      ? "rgba(255, 59, 48, 0.95)"
      : (mode === "hud" && hud?.kind === "mute" && hud.on) || (mode === "activity" && activity?.kind === "low")
      ? "rgba(255, 69, 58, 0.62)"
      : mode === "activity" && activity?.kind === "charging"
        ? "rgba(48, 209, 88, 0.6)"
        : mode === "activity" && activity?.kind === "unplugged"
          ? "rgba(255, 255, 255, 0.34)"
      : mode === "compact" && primary === "clock"
        ? clockState.kind === "stopwatch"
          ? "rgba(255, 214, 10, 0.55)"
          : clockState.kind === "focus" && clockState.phase === "break"
            ? "rgba(48, 209, 88, 0.55)"
            : "rgba(255, 159, 10, 0.55)"
        : mode === "compact" && primary === "download"
          ? "rgba(48, 209, 88, 0.55)"
          : "rgba(255, 255, 255, 0.17)";
  // Attached to the top edge (the notch look) it shows its rim only when what's around it
  // is near black (the app checks the screen there once a second): there the island would
  // otherwise be invisible. The rim fades out toward the screen edge there, so
  // there's no line along the top where island and screen meet.
  const [darkAround, setDarkAround] = useState(false);
  // The app only looks at the screen around the island while it's idle as the notch.
  useEffect(() => {
    send("set_dark_probe", { on: mode === "idle" && idleStyle === "notch" && !tucked && dock === "top" });
  }, [mode, idleStyle, tucked, dock]);
  useEffect(() => {
    call<boolean>("dark_around", undefined, false).then((v) => setDarkAround(!!v)).catch(() => {});
    return on<boolean>("island://dark-around", (v) => setDarkAround(!!v));
  }, []);
  const rimHidden = mode === "ai" || tucked || (attached && !darkAround);
  // As the notch, the rim fades out toward the screen edge (no line where island and screen
  // meet). Set on the element directly: through Motion's style the fade was never taken off
  // again, which left the top of the rim missing after leaving the notch (left/right edges).
  const rimRef = useRef<SVGSVGElement>(null);
  useEffect(() => {
    const el = rimRef.current;
    if (!el) return;
    const m = attached ? `linear-gradient(to bottom, transparent ${TOP}px, #000 ${TOP + 14}px)` : "";
    el.style.maskImage = m;
    el.style.setProperty("-webkit-mask-image", m);
  }, [attached]);

  /* ---- notch attachment (1 = joined to the top edge, 0 = floating) ---- */
  const att = useMotionValue(attached ? 1 : 0);
  useEffect(() => {
    // Detaching uses the bouncier expand spring so it "drips" off the edge.
    animate(att, attached ? 1 : 0, attached ? springs.collapse : { ...springs.press, restDelta: 0.001 });
  }, [attached, springs, att]);
  const [attVisible, setAttVisible] = useState(attached);
  useMotionValueEvent(att, "change", (v) => setAttVisible(v > 0.01));
  useEffect(() => {
    if (attached) setAttVisible(true);
  }, [attached]);
  const dockTop = useTransform(h, (v) => (dock === "bottom" ? TOP - DOCK_GAP - DOCK_H : TOP + v + DOCK_GAP));
  const dockSpace = dockOn ? DOCK_GAP + DOCK_H : 0;
  // At the bottom end of a side edge, leave room for the bubbles under the pill.
  const below = dock === "bottom" ? 0 : dockSpace || (side && along === "end" ? STEP * bubbleCount : 0);
  const above = dock === "bottom" ? dockSpace : 0;
  // On a side edge that room moves the island up a little: it glides there with the same
  // spring as the shape (it used to jump the whole way in one frame on opening and closing).
  const place = `${dock}/${along}`;
  const belowMv = useSettled(below, place, shapeSpring.current);

  /* ---- where the island sits in its window (follows the shape as it morphs) ---- */
  // While it's being moved the island floats in the middle of its window (the window
  // follows the mouse); `float` blends between docked (0) and floating (1). On landing,
  // `landX/Y` start at where it was on screen and spring to 0, so it glides into place.
  // While held, the island keeps its centre exactly where it was picked up (dragOn = 1,
  // centre = dragX/Y) and only the window follows the mouse: one motion, no tug of war.
  const dragOn = useMotionValue(0);
  const dragX = useMotionValue(0);
  const dragY = useMotionValue(0);
  const landX = useMotionValue(0);
  const landY = useMotionValue(0);
  // Where the frame sits for the shape as it is right now…
  const dockedX = useTransform(() => frameShift(islandOrigin(dock, along, w.get(), h.get(), belowMv.get(), above), w.get()).x);
  const dockedY = useTransform(() => frameShift(islandOrigin(dock, along, w.get(), h.get(), belowMv.get(), above), w.get()).y);
  const shiftX = useTransform(() => {
    if (dragOn.get()) return dragX.get() - (FRAME_X + FRAME_W / 2);
    return dockedX.get() + landX.get();
  });
  const shiftY = useTransform(() => {
    if (dragOn.get()) return dragY.get() - h.get() / 2 - TOP;
    return dockedY.get() + landY.get();
  });
  // Pressing scales the pill around its middle; carried, whatever its shape is around its own.
  const scaleFrom = useTransform(() => `50% ${dragOn.get() ? h.get() / 2 : side ? target.h / 2 : dock === "bottom" ? target.h - 18 : 18}px`);
  const origin = islandOrigin(dock, along, target.w, target.h, below, above);
  // …and where it will sit once the shape has settled. At top centre the two are the same:
  // a page appears in its final spot and the island opens around it. On the other edges the
  // frame travels while the shape grows, so whatever is inside is held at its final spot
  // (see Settled) instead of being dragged along: the same feel on every edge.
  const rest = frameShift(origin, target.w);
  const settled = { rest, place, spring: shapeSpring.current, dockedX, dockedY, free: dragOn };
  const dockRef = useRef({ dock, along, above, x: 0, y: 0 });
  dockRef.current = { dock, along, above, x: origin.x + target.w / 2, y: origin.y + target.h / 2 };
  const scaleRef = useRef(sizeScale);
  scaleRef.current = sizeScale;
  /** Pin the island's current centre for the move and tell the backend (it keeps that
   *  point under the cursor). Called the moment it's picked up. */
  const pinForMove = () => {
    const o = islandOrigin(dock, along, w.get(), h.get(), belowMv.get(), above);
    // (Caught while it was still landing: from where it is, not from where it was going.)
    const cx = o.x + w.get() / 2 + landX.get();
    const cy = o.y + h.get() / 2 + landY.get();
    landX.stop();
    landY.stop();
    dragX.set(cx);
    dragY.set(cy);
    dragOn.set(1);
    dragOnRef.current = true;
    landX.set(0);
    landY.set(0);
    send("island_move_anchor", { x: cx * sizeScale, y: cy * sizeScale });
  };
  pinRef.current = pinForMove;
  const carryX = origin.x + target.w / 2;
  const carryY = origin.y + target.h / 2;
  useEffect(() => {
    if (!preview || !dragOn.get()) return;
    animate(dragX, carryX, CARRY);
    animate(dragY, carryY, CARRY);
    send("island_move_anchor", { x: carryX * sizeScale, y: carryY * sizeScale, glide: true });
  }, [preview, carryX, carryY]); // eslint-disable-line react-hooks/exhaustive-deps
  useEffect(() => {
    if (!lifted) {
      dragOn.set(0);
      dragOnRef.current = false;
    }
  }, [lifted, dragOn]);
  useEffect(
    () =>
      on<{ dock: Dock; along: DockAlong }>("move://landing", (to) => {
        // Let go. On screen the island springs home from exactly where it is. The app moves the
        // window for that; in here the island just finishes moving to its spot in the window
        // (usually it's there already, see CARRY). Nothing jumps, so nothing can show up a
        // frame early or late.
        if (dockRef.current.dock !== to.dock || dockRef.current.along !== to.along) flushSync(() => setPreview(to)); // cancelled: back to the old edge
        const d = dockRef.current;
        const o = islandOrigin(d.dock, d.along, w.get(), h.get(), belowMv.get(), d.above);
        const [vx, vy] = [dragX.getVelocity(), dragY.getVelocity()];
        landX.set(dragX.get() - (o.x + w.get() / 2));
        landY.set(dragY.get() - (o.y + h.get() / 2));
        dragX.stop();
        dragY.stop();
        dragOn.set(0);
        const k = scaleRef.current;
        send("island_land_now", { x: d.x * k, y: d.y * k });
        setDropping(true);
        animate(landX, 0, { ...CARRY, velocity: vx });
        animate(landY, 0, { ...CARRY, velocity: vy });
      }),
    [], // eslint-disable-line react-hooks/exhaustive-deps
  );

  /* ---- bubble progress (0 = merged into island, 1 = fully separated) ---- */
  const { bp, visible: bubbleVisible } = useBud(split, springs);
  const { bp: bp2, visible: bubble2Visible } = useBud(split2, springs);

  // Bubble centres relative to the island's centre line. The first is to the right of the pill
  // and the second to its left (on a side edge: below and above it). They grow out of the
  // island as bp goes 0 → 1. In a corner there's only room on one side, toward the middle of
  // the screen, so both go there and the second buds off from the first.
  const stackV = side;
  const bubbleSign = !side && along === "end" ? -1 : 1;
  const inRow = along === "start" || along === "end";
  const bubbleCx = useTransform(() => (stackV ? 0 : bubbleSign * (w.get() / 2 + GAP + BUBBLE / 2 - STEP * (1 - bp.get()))));
  const bubbleCy = useTransform(() => (stackV ? TOP + h.get() + GAP + BUBBLE / 2 - STEP * (1 - bp.get()) : TOP + BUBBLE / 2));
  const bubble2Cx = useTransform(() => (stackV ? 0 : inRow ? bubbleCx.get() + bubbleSign * STEP * bp2.get() : -(w.get() / 2 + GAP + BUBBLE / 2 - STEP * (1 - bp2.get()))));
  const bubble2Cy = useTransform(() => (!stackV ? TOP + BUBBLE / 2 : inRow ? bubbleCy.get() + STEP * bp2.get() : TOP - GAP - BUBBLE / 2 + STEP * (1 - bp2.get())));
  const bubbleScale = useTransform(bp, BUD_SCALE[0], BUD_SCALE[1]);
  const bubble2Scale = useTransform(bp2, BUD_SCALE[0], BUD_SCALE[1]);
  // While island and bubble are one joined shape, the island's hairline would draw a seam
  // across the join: it steps aside for that moment and comes back once they're apart.
  const joinFade = (v: number) => (v <= 0 || v >= 1 ? 1 : v < 0.06 ? 1 - v / 0.06 : v < 0.82 ? 0 : (v - 0.82) / 0.18);
  const rimJoinFade = useTransform(() => Math.min(joinFade(bp.get()), inRow ? 1 : joinFade(bp2.get())));

  /* ---- tell the backend where we are (for click-through + hover) ---- */
  useEffect(() => {
    if (ghostRef.current) return; // the invisible warm-up opening: nothing to hover or click
    const s = sizeScale;
    const cx = origin.x + target.w / 2;
    // (The tab dock counts as the island; bubbles under a side pill don't, they're clicked.)
    const island = tucked
      ? { x: (cx - 110) * s, y: 0, w: 220 * s, h: 3 } // a thin strip at the very top edge
      : attached
      ? { x: (cx - DROP_W / 2) * s, y: 0, w: DROP_W * s, h: DROP_D * s }
      : { x: origin.x * s, y: (origin.y - above) * s, w: target.w * s, h: (target.h + dockSpace) * s };
    // (n = 0: the first bubble, 1: the second one when they stand in a row, -1: the left/top one.)
    const spot = (n: number) => {
      const step = GAP + n * STEP;
      const [x, y] = side
        ? [origin.x + (target.w - BUBBLE) / 2, n < 0 ? origin.y - GAP - BUBBLE : origin.y + target.h + step]
        : along === "end" || n < 0
          ? [origin.x - (n < 0 ? GAP : step) - BUBBLE, origin.y]
          : [origin.x + target.w + step, origin.y];
      return { x: x * s, y: y * s, w: BUBBLE * s, h: BUBBLE * s };
    };
    const bubble = split ? spot(0) : null;
    const bubble2 = split2 ? spot(inRow ? 1 : -1) : null;
    bridge.setHitRects(island, bubble, dock, bubble2);
  }, [target.w, target.h, split, split2, inRow, side, along, dock, sizeScale, attached, tucked, origin.x, origin.y, dockSpace, above, ghost, ghostHidden]);

  // One-time prompt per browser: media playing in a browser without the extension connected
  // → point to the store page (tab titles, live streams and downloads need it).
  const extAsked = useRef(new Set<string>());
  const extCandidate = sessions.find((x) => x.playing && x.source !== "extension" && browserOf(x.id));
  const extBrowser = extCandidate ? browserOf(extCandidate.id) : null;
  useEffect(() => {
    if (!extBrowser || settings.extTips.includes(extBrowser) || extAsked.current.has(extBrowser)) return;
    const b = extBrowser;
    const icon = extCandidate?.icon ?? null;
    // only after it has been playing a few seconds, so a quick blip never triggers it
    const t = setTimeout(async () => {
      if ((await connectedBrowsers()).includes(b)) return;
      extAsked.current.add(b);
      pushBanner({
        id: "tip-ext-" + b,
        app: "Islander",
        title: `See your ${browserName(b)} tabs in the island`,
        body: "Click to get the free browser extension",
        icon,
        glyph: "update",
        tint: "#1c1c1e",
        url: storeFor(b),
        ttl: 10000,
      });
      update({ extTips: [...settings.extTips, b] });
    }, 4000);
    return () => clearTimeout(t);
  }, [extBrowser, settings.extTips]); // eslint-disable-line react-hooks/exhaustive-deps

  useEffect(() => {
    if (settings.moveTipShown) return;
    const t = setTimeout(() => {
      pushBanner({
        id: "tip-move",
        app: "Tip",
        title: "Put the island anywhere",
        body: "Press and hold it, then drag it to any edge of the screen",
        icon: null,
        glyph: "update",
        tint: "#1c1c1e",
        ttl: 9000,
      });
      update({ moveTipShown: true });
    }, 6000);
    return () => clearTimeout(t);
  }, [settings.moveTipShown]); // eslint-disable-line react-hooks/exhaustive-deps

  // Ready Search or Ask's glass ahead of its first opening (see warmGlass).
  useEffect(() => {
    if (!settings.aiGlass) return;
    const t = window.setTimeout(() => {
      warmGlass();
      bridge.glassPrepare(AI_W * sizeScale);
    }, 2500);
    return () => clearTimeout(t);
  }, [settings.aiGlass, sizeScale]);

  // Paused while the island is being moved: capturing a moving area gives black frames.
  const glassOn = mode === "ai" && settings.aiGlass && !lifted;
  useEffect(() => {
    if (!glassOn) return;
    const s = sizeScale;
    const rect = () => {
      const o = islandOrigin(dock, along, AI_W, Math.max(h.get(), AI_BAR_H), belowMv.get(), 0);
      return { x: o.x * s, y: o.y * s, w: AI_W * s, h: Math.max(h.get(), AI_BAR_H) * s };
    };
    bridge.glassStart(rect());
    // Follow the panel as it grows (throttled to the capture rate).
    let last = 0;
    const un = h.on("change", () => {
      const now = performance.now();
      if (now - last > 40) {
        last = now;
        bridge.glassUpdate(rect());
      }
    });
    // The app sends a picture at least once a second. None for two: ask it to start again.
    let asked = performance.now();
    const settle = setInterval(() => {
      const now = performance.now();
      if (now - asked > 2000 && glassAge() > 2000) {
        asked = now;
        bridge.glassStart(rect());
      } else bridge.glassUpdate(rect());
    }, 250);
    return () => {
      un();
      clearInterval(settle);
      bridge.glassStop();
    };
  }, [glassOn, sizeScale, h, dock, along]);

  // Press and hold the island to pick it up; the backend then moves it with the mouse
  // and docks it where you let go (see start_move in main.rs).
  const holdTimer = useRef(0);
  const readyTimer = useRef(0);
  const holdAt = useRef<{ x: number; y: number } | null>(null);
  const swallowClick = useRef(false);
  const NO_LIFT = "[data-no-lift], button, input, textarea, select, a, [role=slider], [draggable=true], .dock-wrap, [contenteditable]";
  // Placing the island by click (Move Island…): a click anywhere on the island's window
  // places it (the drop-zone layer handles clicks everywhere else).
  useEffect(() => {
    if (!lifted) return;
    const place = () => send("island_move_place");
    window.addEventListener("pointerdown", place, true);
    return () => window.removeEventListener("pointerdown", place, true);
  }, [lifted]);
  const liftDown = (e: React.PointerEvent<HTMLElement>) => {
    // Works on every page. On the Search or Ask bar it works even while you're typing:
    // holding still picks the island up, while a quick drag still selects text (moving
    // before the hold completes cancels the pick-up).
    if (e.button !== 0 || lifted) return;
    const t = e.target as HTMLElement;
    const onBar = !!t.closest(".ai-bar") && !t.closest("button, a, [data-no-lift]");
    if (!onBar && (aiSticky || t.closest(NO_LIFT))) return;
    holdAt.current = { x: e.screenX, y: e.screenY };
    clearTimeout(holdTimer.current);
    // Longer than a click: have the drop spots ready by the time it lifts.
    clearTimeout(readyTimer.current);
    readyTimer.current = window.setTimeout(() => holdAt.current && send("island_move_ready"), 110);
    holdTimer.current = window.setTimeout(() => {
      holdAt.current = null;
      swallowClick.current = true;
      pickupRef.current = true;
      // Safety net: a move always ends within 90 s (see run_move), so never stay stuck.
      window.setTimeout(() => (pickupRef.current = false), 95_000);
      pinForMove();
      setPressing(false);
      setLifted(true);
      send("island_move_start", { click: false });
    }, 300);
  };
  const liftMove = (e: React.PointerEvent<HTMLElement>) => {
    // Moving before the hold completes is a normal drag/swipe, not a pick-up.
    const at = holdAt.current;
    if (at && Math.hypot(e.screenX - at.x, e.screenY - at.y) > 8) {
      clearTimeout(holdTimer.current);
      holdAt.current = null;
    }
  };
  const liftUp = () => {
    clearTimeout(holdTimer.current);
    holdAt.current = null;
    setPressing(false);
  };
  // A press that ends anywhere (even off the island) lets it spring back.
  useEffect(() => {
    if (!pressing) return;
    const up = () => setPressing(false);
    window.addEventListener("pointerup", up);
    window.addEventListener("blur", up);
    return () => {
      window.removeEventListener("pointerup", up);
      window.removeEventListener("blur", up);
    };
  }, [pressing]);

  // (The showcase stage hit-tests like the native side, so it opts out of DOM hover too.)
  const domHover = bridge.isNative || (window as unknown as { __stageHover?: boolean }).__stageHover
    ? {}
    : { onPointerEnter: () => setHoverDelayed(true), onPointerLeave: () => setHoverDelayed(false) };

  const contentKey =
    mode === "ai"
      ? aiThinking
        ? "ai-thinking"
        : "ai"
      : mode === "expanded"
        ? `x-${tab}`
        : mode === "incoming"
          ? `in-${incomingReq?.id}`
        : mode === "rec"
          ? "rec-panel"
        : mode === "banner"
          ? `b-${banner?.id}`
          : mode === "activity"
            ? `act-${activity?.id}`
          : mode === "hud"
            ? `hud-${hud?.kind}${hud?.kind === "mute" ? `-${hud.seq}` : ""}`
            : mode === "compact"
              ? primary === "media"
                ? `c-${session?.id}`
                : `c-${primary}`
              : `idle-${idleStyle}`;

  const contentVariants = {
    // New content starts resolving right away (it used to wait ~70 ms), the old one leaves a
    // bit quicker: the island answers the moment you reach it instead of after a beat.
    initial: (d: number) => ({ opacity: 0, scale: 0.93, filter: "blur(8px)", x: mode === "expanded" ? d * 28 : 0 }),
    animate: {
      opacity: 1, scale: 1, filter: "blur(0px)", x: 0,
      transition: { ...springs.content, delay: 0.015, opacity: { duration: 0.2, delay: 0.03, ease: [0.2, 0, 0, 1] as const }, filter: { duration: 0.26, delay: 0.015, ease: [0.2, 0, 0, 1] as const } },
    },
    exit: (d: number) => ({
      opacity: 0, scale: 0.93, filter: "blur(8px)", x: mode === "expanded" ? -d * 28 : 0,
      transition: { duration: 0.15, ease: [0.4, 0, 1, 1] as const },
    }),
  };

  const openBubble = (kind: BubbleKind) => {
    if (kind === "media") {
      if (otherMedia) onSelect(otherMedia.id);
    } else if (kind === "rec") {
      setRecCard(true);
      setClickOpen(true);
      setHover(true);
    } else window.dispatchEvent(new CustomEvent("island:goto", { detail: kind === "clock" ? "clock" : "downloads" }));
  };
  const bubbleProps = { session: otherMedia, downloads, clock: clockState, fill, onOpen: openBubble };

  return (
    <div
      className={`stage ${mode === "ai" ? "ai-open" : ""}`}
      style={ghost || ghostHidden ? { zoom: sizeScale, opacity: 0.004, pointerEvents: "none" } : { zoom: sizeScale, opacity: 1, transition: "opacity 0.35s ease" }}
      onPointerDown={(e) => {
        if (mode === "ai" && e.target === e.currentTarget) closeAi();
      }}
    >
      {/* Everything moves together to the edge the island is docked on. */}
      <motion.div className="stage-shift" style={{ x: shiftX, y: shiftY }}>
      {/* Gooey bridge layer: blurred + alpha-thresholded copy that only shows where shapes meet. */}
      {(bubbleVisible || bubble2Visible) && mode !== "expanded" && solid && (
        <GooLayer w={w} h={h} fill={fill} cx={bubbleCx} cy={bubbleCy} scale={bubbleScale} cx2={bubble2Cx} cy2={bubble2Cy} scale2={bubble2Scale} />
      )}

      {attVisible && <Waterdrop att={att} fill={fill} outline={darkAround && attached} />}


      {/* Backdrop: a soft, blurred shadow behind the open island (like iOS dimming the
          background when the island expands). Follows the shape as it morphs. */}
      <motion.svg
        className="island-backdrop"
        width={WIN_W}
        height={FRAME_H + SHADOW_PAD}
        style={{ top: 0, marginLeft: -WIN_W / 2 }}
        initial={false}
        animate={{ opacity: mode === "expanded" || mode === "ai" || mode === "incoming" || mode === "rec" || (lifted && !dropping) ? 1 : 0 }}
        transition={{ duration: mode === "expanded" || mode === "ai" || mode === "incoming" || mode === "rec" ? 0.35 : 0.25, ease: [0.25, 0.1, 0.25, 1] }}
      >
        {/* The blur is an SVG filter over the whole frame (not a CSS-blurred layer), so
            the renderer can never clip it into a hard-edged box while the island resizes. */}
        <defs>
          {/* The whole window wide, so a wide panel (AI is 440 of the 460 px frame) has room
              for the blur to fade out instead of being cut into a hard-edged box. */}
          <filter id="island-shadow" filterUnits="userSpaceOnUse" x={0} y={0} width={WIN_W} height={FRAME_H + SHADOW_PAD}>
            <feGaussianBlur stdDeviation={13} />
          </filter>
        </defs>
        {/* The filter sits on an unshifted group, and the layer starts at the window's top
            edge: a filter region in userSpaceOnUse is measured in the filtered element's own
            coordinates, so on the shifted path it began at the shape's left/top edge and cut
            the blur off there in a straight line. */}
        <g filter="url(#island-shadow)">
          <motion.path d={rimPath} fill="rgba(0,0,0,0.38)" style={{ x: (WIN_W - FRAME_W) / 2, y: TOP + 10 }} />
        </g>
      </motion.svg>

      <motion.div
        className="island"
        style={{
          width: FRAME_W,
          height: FRAME_H,
          marginLeft: -FRAME_W / 2,
          top: TOP,
          clipPath: clip,
          // Pressing and lifting scale it around the pill's middle, whichever way it stands.
          transformOrigin: scaleFrom,
        }}
        initial={false}
        animate={{
          backgroundColor: mode === "ai" && !aiThinking ? "rgba(0,0,0,0)" : fill,
          // Pressed: it gives a little; held long enough: it pops up off the screen
          // (a soft overshoot, like lifting an app icon); let go: it settles as it lands.
          scale: lifted && !dropping ? 1.06 : pressing && mode !== "expanded" && mode !== "ai" ? 0.95 : 1,
        }}
        transition={{
          ...springs.press,
          scale: lifted && !dropping ? LIFT : dropping ? LAND : springs.press,
          backgroundColor: { duration: mode === "ai" ? 0.35 : 0.2 },
        }}
        onWheel={onWheel}
        onPointerDown={(e) => {
          if (e.button === 0) swipe.current = { y: e.clientY, t: performance.now() };
          if (e.button === 0) setPressing(true);
          liftDown(e);
        }}
        onPointerMove={liftMove}
        onPointerCancel={liftUp}
        onClickCapture={(e) => {
          if (swallowClick.current) {
            swallowClick.current = false;
            e.stopPropagation();
            e.preventDefault();
          }
        }}
        onPointerUp={(e) => {
          liftUp();
          const st = swipe.current;
          swipe.current = null;
          if (!st || pinned || aiSticky || mode !== "expanded") return;
          if (st.y - e.clientY > 36 && performance.now() - st.t < 600) {
            setClickOpen(false);
            setHover(false); // stays closed until the cursor leaves and comes back
          }
        }}
        onClick={() => {
          if (mode !== "expanded" && mode !== "ai") {
            setClickOpen(true);
            setHover(true);
          }
        }}
        onContextMenu={(e) => {
          e.preventDefault();
          bridge.showContextMenu();
        }}
        {...domHover}
      >
        <AnimatePresence>
          {mode === "ai" && !aiThinking && (
            <Settled key="glass" {...settled} onlyX>
            <motion.div
              className="glass-layer"
              style={{ left: (FRAME_W - AI_W) / 2 }}
              initial={{ opacity: 0 }}
              animate={{ opacity: 1, transition: { duration: 0.3 } }}
              exit={{ opacity: 0, transition: { duration: 0.2 } }}
            >
              <LiquidGlass
                width={AI_W}
                height={h}
                radius={r}
                clearFrom={aiView === "search" ? AI_BAR_H : Math.max(72, aiH * 0.3)}
                tintTop={aiView === "search" ? 0.62 : 0.97}
                tintBottom={aiView === "search" ? 0.5 : 0.28}
                maxHeight={FRAME_H}
              />
            </motion.div>
            </Settled>
          )}
        </AnimatePresence>

        {/* Rim: a stroke along the same outline as the clip (only its inner half shows). */}
        <motion.svg
          className="island-rim"
          width={FRAME_W}
          height={FRAME_H}
          style={{
            opacity: rimJoinFade,
          }}
          ref={rimRef}
        >
          <motion.path
            d={rimPath}
            fill="none"
            strokeWidth={2.8}
            initial={false}
            animate={{ stroke: rimColor, opacity: rimHidden ? 0 : 1 }}
            transition={{ stroke: { duration: 0.45, ease: [0.4, 0, 0.2, 1] }, opacity: { duration: 0.25 } }}
          />
        </motion.svg>

        <AnimatePresence initial={false} custom={dir}>
          <Settled key={vertical ? `${contentKey}:v` : contentKey} {...settled}>
          <motion.div
            className="content"
            custom={dir}
            variants={contentVariants}
            initial="initial"
            animate="animate"
            exit="exit"
          >
            {mode === "compact" && vertical && primary === "media" && session && <MediaCompactV session={session} />}
            {mode === "compact" && vertical && primary === "clock" && <ClockCompactV />}
            {mode === "compact" && vertical && primary === "download" && <DownloadCompactV active={downloads} />}
            {mode === "compact" && !vertical && primary === "media" && session && <MediaCompact session={session} width={COMPACT_MEDIA.w} height={COMPACT_MEDIA.h} />}
            {mode === "compact" && !vertical && primary === "clock" && <ClockCompact width={COMPACT_CLOCK.w} height={COMPACT_CLOCK.h} />}
            {mode === "compact" && !vertical && primary === "download" && <DownloadCompact active={downloads} width={SIZES.compact.w} height={SIZES.compact.h} />}
            {mode === "banner" && banner && <Banner banner={banner} width={SIZES.banner.w} />}
            {mode === "incoming" && incomingReq && <IncomingCard req={incomingReq} />}
            {mode === "rec" && <RecPanel />}
            {mode === "compact" && primary === "rec" && (vertical ? <RecCompactV /> : <RecCompact width={COMPACT_REC.w} height={COMPACT_REC.h} />)}
            {mode === "hud" && hud && (vertical ? <HudV hud={hud} /> : <Hud hud={hud} />)}
            {mode === "activity" && activity?.kind === "device" && <DeviceActivity device={activity.device} />}
            {mode === "activity" && activity && activity.kind !== "device" && <PowerActivity kind={activity.kind} percent={activity.percent} />}
            {mode === "expanded" && tab === "media" && (
              <MediaExpanded
                session={session}
                sessions={sessions}
                width={SIZES.media.w}
                height={SIZES.media.h}
                onCommand={(a) => session && onCommand(session.id, a)}
                onSelect={onSelect}
                onExtraHeight={setMediaExtra}
                onWidth={setMediaW}
              />
            )}
            {mode === "expanded" && tab === "media" && (
              <AnimatePresence>
                {mediaVol && (
                  <motion.div
                    key="media-vol"
                    className="media-vol"
                    style={{ top: SIZES.media.h + mediaExtra + 2, width: mediaW ?? SIZES.media.w }}
                    initial={{ opacity: 0, y: -8, filter: "blur(4px)" }}
                    animate={{ opacity: 1, y: 0, filter: "blur(0px)" }}
                    exit={{ opacity: 0, y: -6, filter: "blur(3px)", transition: { duration: 0.16 } }}
                    transition={{ type: "spring", stiffness: 420, damping: 32 }}
                  >
                    <MediaVolume muted={mediaVol.on} value={mediaVol.value} />
                  </motion.div>
                )}
              </AnimatePresence>
            )}
            {mode === "expanded" && tab === "downloads" && <DownloadsPanel items={dlItems} width={SIZES.downloads.w} height={target.h} />}
            {mode === "expanded" && tab === "today" && <TodayPanel width={SIZES.today.w} height={SIZES.today.h} />}
            {mode === "expanded" && tab === "weather" && <WeatherPanel width={SIZES.weather.w} height={SIZES.weather.h} />}
            {mode === "expanded" && tab === "clock" && <ClockPanel width={SIZES.clock.w} height={SIZES.clock.h} />}
            {mode === "expanded" && tab === "notes" && <NotesPanel width={SIZES.notes.w} height={SIZES.notes.h} />}
            {mode === "expanded" && tab === "shelf" && <ShelfPanel width={SIZES.shelf.w} height={target.h} dragging={dragging} />}
            {mode === "expanded" && tab === "clipboard" && <ClipboardPanel width={SIZES.clipboard.w} height={target.h} />}
            {mode === "expanded" && tab === "stats" && <StatsPanel width={SIZES.stats.w} height={SIZES.stats.h} />}
            {mode === "expanded" && tab === "controls" && <ControlsPanel width={SIZES.controls.w} height={SIZES.controls.h} onExtraHeight={setControlsExtra} />}
            {mode === "ai" && aiThinking && <AiThinking />}
            {mode === "ai" && !aiThinking && <AiPanel width={AI_W} active={aiSticky} onActivate={activateAi} onShape={onAiShape} onClose={closeAi} />}
          </motion.div>
          </Settled>
        </AnimatePresence>

      </motion.div>

      {warmTab && !expanded && !aiSticky && (
        <div className="warm-layer" aria-hidden>
          {warmTab === "dock" ? (
            <TabDock tabs={TABS} active={tab} top={warmDockTop} fill={fill} onSelect={() => {}} onReorder={() => {}} />
          ) : warmTab === "think" ? (
            // What Enter turns Search into: its glow is drawn by filters nothing else uses.
            <div className="warm-panel" style={{ width: THINKING_SIZE.w, height: THINKING_SIZE.h, background: fill, borderRadius: THINKING_SIZE.r }}>
              <AiThinking />
            </div>
          ) : warmTab === "ai" ? (
            <div className="warm-panel" style={{ width: AI_W, height: AI_BAR_H, borderRadius: AI_BAR_H / 2 }}>
              {settings.aiGlass && (
                <LiquidGlass width={AI_W} height={warmAiH} radius={warmAiR} clearFrom={AI_BAR_H} tintTop={0.62} tintBottom={0.5} maxHeight={FRAME_H} />
              )}
              <AiPanel width={AI_W} active={false} onActivate={() => {}} onShape={() => {}} onClose={() => {}} />
            </div>
          ) : (
            <motion.div
              key={warmTab}
              className="warm-panel"
              style={{ width: SIZES[warmTab === "cover" ? "media" : warmTab].w, height: SIZES[warmTab === "cover" ? "media" : warmTab].h, background: fill, borderRadius: SIZES[warmTab === "cover" ? "media" : warmTab].r }}
              initial={{ opacity: 0, scale: 0.92, filter: "blur(10px)" }}
              animate={{ opacity: 1, scale: 1, filter: "blur(0px)" }}
              transition={{ duration: 0.12 }}
            >
              {(warmTab === "media" || warmTab === "cover") && (
                <MediaExpanded
                  key={warmTab}
                  session={session}
                  sessions={sessions}
                  width={SIZES.media.w}
                  height={SIZES.media.h}
                  onCommand={() => {}}
                  onSelect={() => {}}
                  onExtraHeight={() => {}}
                  warm={warmTab === "cover"}
                />
              )}
              {warmTab === "downloads" && <DownloadsPanel items={dlItems} width={SIZES.downloads.w} height={SIZES.downloads.h} />}
              {warmTab === "today" && <TodayPanel width={SIZES.today.w} height={SIZES.today.h} />}
              {warmTab === "weather" && <WeatherPanel width={SIZES.weather.w} height={SIZES.weather.h} />}
              {warmTab === "clock" && <ClockPanel width={SIZES.clock.w} height={SIZES.clock.h} />}
              {warmTab === "notes" && <NotesPanel width={SIZES.notes.w} height={SIZES.notes.h} />}
              {warmTab === "shelf" && <ShelfPanel width={SIZES.shelf.w} height={SIZES.shelf.h} dragging={false} scan={false} />}
              {warmTab === "clipboard" && <ClipboardPanel width={SIZES.clipboard.w} height={SIZES.clipboard.h} />}
              {warmTab === "stats" && <StatsPanel width={SIZES.stats.w} height={SIZES.stats.h} />}
              {warmTab === "controls" && <ControlsPanel width={SIZES.controls.w} height={SIZES.controls.h} onExtraHeight={() => {}} />}
            </motion.div>
          )}
        </div>
      )}

      {/* Tab dock: one icon per tab under the open island (click, hover, drag to rearrange). */}
      <AnimatePresence>
        {(expanded || aiSticky) && !aiThinking && mode !== "incoming" && mode !== "banner" && TABS.length > 1 && (
          <Settled key="dock" {...settled} onlyX front>
          <TabDock
            tabs={TABS}
            active={tab}
            top={dockTop}
            over={dock === "bottom"}
            fill={fill}
            onSelect={(t) => {
              if (recOn) setRecBrowse(true);
              if (aiSticky) {
                setAiSticky(false);
                bridge.aiFocus(false);
                bridge.glassStop();
                setHover(true);
              }
              holdAfterTabPick(); // after aiFocus(false), which also clears the hold
              if (t === tab) return;
              setDir(TABS.indexOf(t) > TABS.indexOf(tab) ? 1 : -1);
              setTab(t);
              tabLock.current = Date.now();
            }}
            onReorder={(order) => update({ modules: order.filter((t): t is ModuleId => t !== "downloads") })}
            onWheel={(e) => flickTab(e)}
          />
          </Settled>
        )}
      </AnimatePresence>

      {/* The second first in the markup: in a row it comes out from behind the first. */}
      {bubble2Visible && <SideBubble key="second" kind={kind2} bp={bp2} cx={bubble2Cx} cy={bubble2Cy} scale={bubble2Scale} {...bubbleProps} />}
      {bubbleVisible && <SideBubble key="first" kind={kind1} bp={bp} cx={bubbleCx} cy={bubbleCy} scale={bubbleScale} {...bubbleProps} />}

      {/* Camera/mic dot: in the middle of the idle island, beside it otherwise. */}
      {settings.privacyDots && !side && <PrivacyDots islandW={w} islandH={h} bubbles={inRow ? bubbleCount : Math.min(bubbleCount, 1)} flip={along === "end"} centered={mode === "idle" && !tucked} attached={attached} />}
      </motion.div>
    </div>
  );
}

/* ---------------- Held in place while the shape moves ---------------- */

/** How far the frame is shifted from its own spot when the island (width w) is at `o`. */
function frameShift(o: { x: number; y: number }, w: number) {
  return { x: o.x - (FRAME_X + (FRAME_W - w) / 2), y: o.y - TOP };
}

/** Springs to `value` when it changes; on another edge of the screen it starts there. */
function useSettled(value: number, place: string, spring: SpringSet["expand"]) {
  const mv = useMotionValue(value);
  const at = useRef(place);
  // Done while rendering, not in an effect: Motion re-subscribes the values computed from this
  // one after each render, and a change made in between would never reach them.
  if (at.current !== place) {
    at.current = place;
    mv.jump(value);
  }
  useLayoutEffect(() => {
    if (mv.get() !== value) animate(mv, value, spring);
  }, [value, place]); // eslint-disable-line react-hooks/exhaustive-deps
  return mv;
}

interface SettledProps {
  /** The frame's shift once the shape has settled. */
  rest: { x: number; y: number };
  place: string;
  spring: SpringSet["expand"];
  /** Its shift right now. */
  dockedX: MotionValue<number>;
  dockedY: MotionValue<number>;
  /** 1 while the island is carried around: then things simply ride along. */
  free: MotionValue<number>;
}

/** What to add inside the moving frame to stay at the settled spot. */
function useSettledOffset({ rest, place, spring, dockedX, dockedY, free }: SettledProps) {
  const ax = useSettled(rest.x, place, spring);
  const ay = useSettled(rest.y, place, spring);
  const x = useTransform(() => (free.get() ? 0 : ax.get() - dockedX.get()));
  const y = useTransform(() => (free.get() ? 0 : ay.get() - dockedY.get()));
  return { x, y };
}

/** A page of the island, held at the spot where it belongs once the shape has settled. One
 *  that's leaving keeps the spot it had (AnimatePresence stops updating it). */
function Settled({ children, onlyX, front, ...p }: SettledProps & { children: ReactNode; onlyX?: boolean; front?: boolean }) {
  const { x, y } = useSettledOffset(p);
  return (
    <motion.div className="settled" style={{ x, y: onlyX ? 0 : y, zIndex: front ? 3 : undefined }}>
      {children}
    </motion.div>
  );
}

/* ---------------- Goo ---------------- */

const BUD_SCALE: [number[], number[]] = [[0, 0.6, 1], [0.55, 0.92, 1]];

/** A bubble's progress out of the island (0 = merged, 1 = its own shape). */
function useBud(on: boolean, springs: SpringSet) {
  const bp = useMotionValue(on ? 1 : 0);
  useEffect(() => {
    animate(bp, on ? 1 : 0, on ? springs.bubble : { ...springs.collapse, restDelta: 0.001 });
  }, [on, springs, bp]);
  const [visible, setVisible] = useState(on);
  useMotionValueEvent(bp, "change", (v) => setVisible(v > 0.004));
  useEffect(() => {
    if (on) setVisible(true);
  }, [on]);
  return { bp, visible };
}

/** One live activity beside the island: a timer, a recording, downloads or another player. */
function SideBubble({ kind, bp, cx, cy, scale, session, downloads, clock, fill, onOpen }: {
  kind: BubbleKind | null;
  bp: MotionValue<number>;
  cx: MotionValue<number>;
  cy: MotionValue<number>;
  scale: MotionValue<number>;
  session: MediaSession | null;
  downloads: React.ComponentProps<typeof DownloadMinimal>["active"];
  clock: { kind: string };
  fill: string;
  onOpen(kind: BubbleKind): void;
}) {
  // While it melts back in, keep showing what it showed (fading), not nothing.
  const last = useRef(kind);
  if (kind) last.current = kind;
  const shown = kind ?? last.current;
  const lastSession = useRef(session);
  if (session) lastSession.current = session;
  const player = session ?? lastSession.current;

  const x = useTransform(cx, (v) => v - BUBBLE / 2);
  const y = useTransform(cy, (v) => v - BUBBLE / 2);
  // What's inside arrives only once it has pulled free (and leaves first when it melts back):
  // a fade with a little scale and blur, so it resolves instead of popping. The coloured
  // ring likewise appears only once it's its own shape, never as a circle over the island.
  const opacity = useTransform(bp, [0.55, 0.95], [0, 1]);
  const inner = useTransform(bp, [0.5, 1], [0.6, 1]);
  const blur = useTransform(bp, [0.5, 0.95], [6, 0], { clamp: true });
  const filter = useTransform(blur, (b) => (b > 0.05 ? `blur(${b.toFixed(2)}px)` : "none"));
  const rim = useTransform(bp, [0.72, 1], [0, 1]);
  const ring =
    shown === "clock"
      ? clock.kind === "stopwatch"
        ? "rgba(255, 214, 10, 0.55)"
        : "rgba(255, 159, 10, 0.55)"
      : shown === "download"
        ? "rgba(48, 209, 88, 0.55)"
        : shown === "rec"
          ? "rgba(255, 59, 48, 0.6)"
          : "rgba(255, 255, 255, 0.17)";
  return (
    <motion.div
      className="bubble"
      style={{ x, y, scale, top: 0, width: BUBBLE, height: BUBBLE, background: fill }}
      whileTap={{ scale: 0.9 }}
      onClick={() => kind && onOpen(kind)}
      onContextMenu={(e) => {
        e.preventDefault();
        bridge.showContextMenu();
      }}
    >
      <motion.span className="bubble-rim" style={{ opacity: rim }} initial={false} animate={{ boxShadow: `inset 0 0 0 1.4px ${ring}` }} transition={{ duration: 0.45 }} />
      <motion.div className="bubble-in" style={{ opacity, scale: inner, filter }}>
        {/* The left activity taking over the right spot: the two dissolve into each other. */}
        <AnimatePresence initial={false}>
          <motion.div
            key={shown ?? "none"}
            className="bubble-in"
            initial={{ opacity: 0, scale: 0.6 }}
            animate={{ opacity: 1, scale: 1 }}
            exit={{ opacity: 0, scale: 0.6 }}
            transition={{ duration: 0.22, ease: [0.2, 0, 0, 1] }}
          >
            {shown === "clock" ? <ClockMinimal /> : shown === "rec" ? <RecMinimal /> : shown === "download" ? <DownloadMinimal active={downloads} /> : player && <MediaMinimal session={player} />}
          </motion.div>
        </AnimatePresence>
      </motion.div>
    </motion.div>
  );
}

function GooLayer({ w, h, cx, cy, scale, cx2, cy2, scale2, fill }: Record<"w" | "h" | "cx" | "cy" | "scale" | "cx2" | "cy2" | "scale2", MotionValue<number>> & { fill: string }) {
  const W = 700;
  const rectX = useTransform(w, (v) => W / 2 - v / 2);
  const rx = useTransform(h, (v) => v / 2);
  const ccx = useTransform(cx, (v) => W / 2 + v);
  const cr = useTransform(scale, (s) => (BUBBLE / 2) * s);
  const ccx2 = useTransform(cx2, (v) => W / 2 + v);
  const cr2 = useTransform(scale2, (s) => (BUBBLE / 2) * s);
  return (
    <svg className="goo" width={W} height={240} style={{ marginLeft: -W / 2 }}>
      <defs>
        <filter id="goo" x="-20%" y="-50%" width="140%" height="200%" colorInterpolationFilters="sRGB">
          <feGaussianBlur in="SourceGraphic" stdDeviation="4" />
          <feColorMatrix values="1 0 0 0 0  0 1 0 0 0  0 0 1 0 0  0 0 0 20 -9" />
        </filter>
      </defs>
      <g filter="url(#goo)">
        <motion.rect x={rectX} y={TOP} width={w} height={h} rx={rx} fill={fill} />
        <motion.circle cx={ccx} cy={cy} r={cr} fill={fill} />
        <motion.circle cx={ccx2} cy={cy2} r={cr2} fill={fill} />
      </g>
    </svg>
  );
}

/* ---------------- Notch ---------------- */

/**
 * The idle waterdrop notch, joined to the top edge of the screen: it leaves the edge
 * tangentially (so there's no visible seam), curves in quickly at the shoulders,
 * tapers, and ends in a small rounded bottom. `att` 1 → full drop, 0 → gone
 * (it shrinks back up into the edge while the pill grows out underneath).
 */
function Waterdrop({ att, fill, outline }: { att: MotionValue<number>; fill: string; outline: boolean }) {
  const W = 200;
  const d = useTransform(att, (raw) => {
    const a = Math.max(0, Math.min(1, raw));
    const c = W / 2;
    const Y = (y: number) => (y * a).toFixed(3);
    const R = (x: number, y: number) => `${(c + x * a).toFixed(3)} ${Y(y)}`;
    const L = (x: number, y: number) => `${(c - x * a).toFixed(3)} ${Y(y)}`;
    // The curved edge only (no line along the top, where the drop meets the screen edge).
    return [
      `M ${R(33, 0)}`,
      // right shoulder → taper → rounded bottom
      `C ${R(25, 0)} ${R(20, 1.6)} ${R(18, 4.6)}`,
      `C ${R(16.2, 7.4)} ${R(10.5, 11.2)} ${R(7.6, 13.4)}`,
      `C ${R(5.4, 15.1)} ${R(2.6, 16)} ${R(0, 16)}`,
      // mirror back up the left side
      `C ${L(2.6, 16)} ${L(5.4, 15.1)} ${L(7.6, 13.4)}`,
      `C ${L(10.5, 11.2)} ${L(16.2, 7.4)} ${L(18, 4.6)}`,
      `C ${L(20, 1.6)} ${L(25, 0)} ${L(33, 0)}`,
    ].join(" ");
  });
  const filled = useTransform(d, (e) => `${e} Z`);
  // On a near-black screen a black drop vanishes, so it gets a thin grey edge there (the
  // app checks the screen beside it once a second). It fades in from the screen edge down,
  // so no line runs along the top.
  return (
    <svg className="notch" width={W} height={40} style={{ marginLeft: -W / 2 }}>
      <defs>
        <linearGradient id="drop-edge" x1="0" y1="0" x2="0" y2="16" gradientUnits="userSpaceOnUse">
          <stop offset="0" stopColor="#fff" stopOpacity="0" />
          <stop offset="0.3" stopColor="#fff" stopOpacity="0.34" />
          <stop offset="1" stopColor="#fff" stopOpacity="0.34" />
        </linearGradient>
      </defs>
      <motion.path d={filled} fill={fill} />
      <motion.path
        d={d}
        fill="none"
        stroke="url(#drop-edge)"
        strokeWidth={1.4}
        strokeLinecap="round"
        initial={false}
        animate={{ opacity: outline ? 1 : 0 }}
        transition={{ duration: 0.3 }}
      />
    </svg>
  );
}

/** Height the media page grows by while the volume row shows. */
const MEDIA_VOL_H = 40; // 16 above the row (like the gaps above), 22 row, room to match the top padding below

function MediaVolume({ muted, value }: { muted: boolean; value: number }) {
  const level = muted ? 0 : value;
  return (
    <div className="media-vol-row">
      <span className="media-vol-ico">
        <Speaker level={level} muted={muted} />
      </span>
      <div className="hud-bar">
        <motion.div className="hud-fill" initial={false} animate={{ width: `${Math.round(level * 100)}%` }} transition={{ type: "spring", stiffness: 600, damping: 40 }} />
      </div>
      <span className="media-vol-num">{Math.round(level * 100)}</span>
    </div>
  );
}
