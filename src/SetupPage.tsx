// First-run Setup: the "installation" users go through on Islander's first start (and the
// first start after the update that introduced it). A welcome, a short tour that can be
// skipped at any point, then connecting the browser extension, which is required: the
// island only switches on once a browser is connected. If no supported browser can be
// connected, a "My browser isn't listed" way out appears after a while, so nobody is
// locked out. It shares the Settings window's look and building blocks.
import { AnimatePresence, motion } from "motion/react";
import { useEffect, useRef, useState, type ReactNode } from "react";
import { useSettings } from "./lib/settings";
import { call, on as onEvent, send } from "./lib/native";
import type { Peer } from "./lib/nearby";
import { invoke } from "@tauri-apps/api/core";
import { isTauri } from "./bridge";
import { browserName, connectedBrowsers, STORE, type Browser } from "./lib/extension";
import { Group, Ico, Row, Switch } from "./SettingsPage";

const APP_VERSION = __APP_VERSION__;
const ESCAPE_AFTER_MS = 45_000;

type StepId = "welcome" | "island" | "move" | "nearby" | "downloads" | "browser" | "done";
const STEPS: { id: StepId; label: string; color: string; icon: ReactNode; tour?: boolean }[] = [
  { id: "welcome", label: "Welcome", color: "linear-gradient(180deg,#3a3a3e,#1b1b1d)", icon: <span className="su-mini-logo" /> },
  { id: "island", label: "The island", color: "#0a84ff", tour: true, icon: <Ico d="M7 8.5h10a3.5 3.5 0 0 1 0 7H7a3.5 3.5 0 0 1 0-7z" /> },
  { id: "move", label: "Move it", color: "#30d158", tour: true, icon: <Ico d="M12 3v18M3 12h18M12 3l-3 3M12 3l3 3M12 21l-3-3M12 21l3-3M3 12l3-3M3 12l3 3M21 12l-3-3M21 12l-3 3" /> },
  { id: "nearby", label: "Nearby sharing", color: "#ff9f0a", tour: true, icon: <Ico d="M12 13.5a1.5 1.5 0 1 0 0-3 1.5 1.5 0 0 0 0 3zM8.5 15.5a5 5 0 0 1 0-7M15.5 8.5a5 5 0 0 1 0 7M5.6 18.4a9 9 0 0 1 0-12.8M18.4 5.6a9 9 0 0 1 0 12.8" /> },
  { id: "downloads", label: "Downloads", color: "#5e5ce6", tour: true, icon: <Ico d="M12 4v11M7.5 10.5 12 15l4.5-4.5M5 19.5h14" /> },
  { id: "browser", label: "Browser", color: "#ff453a", icon: <Ico d="M12 21a9 9 0 1 0 0-18 9 9 0 0 0 0 18zM3.5 9h17M3.5 15h17M12 3c2.4 2.6 3.6 5.6 3.6 9s-1.2 6.4-3.6 9c-2.4-2.6-3.6-5.6-3.6-9S9.6 5.6 12 3z" /> },
  { id: "done", label: "Ready", color: "#30d158", icon: <Ico d="M5 12.5l4.5 4.5L19 7.5" /> },
];
const order = (id: StepId) => STEPS.findIndex((s) => s.id === id);

export function SetupPage() {
  const { settings: s, update } = useSettings();
  // Updating from a version without Setup: straight to the extension (everything else is
  // still there in the sidebar for anyone who wants the tour).
  const [step, setStep] = useState<StepId>(() => (s.setupUpgrade ? "browser" : "welcome"));
  const [dir, setDir] = useState(1);
  const [seen, setSeen] = useState<Set<StepId>>(() => new Set(s.setupUpgrade ? STEPS.map((x) => x.id).filter((x) => x !== "done") : ["welcome"]));
  const [connected, setConnected] = useState<string[]>([]);
  // Settings arrive a moment after the window opens: jump once they say it's an update.
  const jumped = useRef(false);
  useEffect(() => {
    if (!s.setupUpgrade || jumped.current) return;
    jumped.current = true;
    if (step === "welcome") {
      setSeen(new Set(STEPS.map((x) => x.id).filter((x) => x !== "done")));
      setStep("browser");
    }
  }, [s.setupUpgrade]); // eslint-disable-line react-hooks/exhaustive-deps
  const [noBrowser, setNoBrowser] = useState(false);

  const go = (to: StepId) => {
    if (to === "done" && !connected.length && !noBrowser) return; // the extension step can't be skipped
    setDir(order(to) >= order(step) ? 1 : -1);
    setSeen((v) => new Set(v).add(to));
    setStep(to);
  };
  const next = () => go(STEPS[Math.min(order(step) + 1, STEPS.length - 1)].id);
  const back = () => go(STEPS[Math.max(order(step) - 1, 0)].id);
  const tour = !!STEPS[order(step)].tour;

  // Live extension status, all through Setup (it can be connected at any point).
  useEffect(() => {
    let alive = true;
    const poll = () => connectedBrowsers().then((b) => alive && setConnected(b));
    poll();
    const t = setInterval(poll, 1000);
    return () => {
      alive = false;
      clearInterval(t);
    };
  }, []);

  // The moment a browser connects on its step, celebrate briefly, then move on.
  // Keyed on the yes/no, not the array: the poll hands back a fresh array every second,
  // which would cancel the pending move each time.
  const isConnected = connected.length > 0;
  const wasConnected = useRef(false);
  useEffect(() => {
    const rising = isConnected && !wasConnected.current;
    wasConnected.current = isConnected;
    if (rising && step === "browser") {
      const t = setTimeout(() => go("done"), 1600);
      return () => clearTimeout(t);
    }
  }, [isConnected, step]); // eslint-disable-line react-hooks/exhaustive-deps

  const finish = () => {
    if (isTauri) invoke("setup_finish", { noBrowser: !connected.length }).catch(() => {});
    else send("setup_finish", { noBrowser: !connected.length }); // browser preview
  };

  const primary: { label: string; onClick(): void; disabled?: boolean } =
    step === "welcome"
      ? { label: "Show Me Around", onClick: next }
      : step === "browser"
        ? { label: connected.length ? "Continue" : "Waiting for your browser…", onClick: next, disabled: !connected.length && !noBrowser }
        : step === "done"
          ? { label: "Start Islander", onClick: finish }
          : { label: "Continue", onClick: next };

  return (
    <div className="sp-app su-app">
      <aside className="sp-side">
        <div className="sp-brand">
          <div className="sp-appicon">
            <span />
          </div>
          <div>
            <div className="sp-brand-name">Islander Setup</div>
            <div className="sp-brand-ver">Version {APP_VERSION}</div>
          </div>
        </div>
        <nav className="sp-nav su-steps">
          {STEPS.map((st, i) => {
            const done = st.id === "browser" ? connected.length > 0 : seen.has(st.id) && order(st.id) < order(step);
            const reachable = seen.has(st.id) || (st.id !== "done" && order(st.id) <= order("browser"));
            return (
              <button
                key={st.id}
                className={`sp-nav-item su-step ${step === st.id ? "on" : ""} ${reachable ? "" : "future"} ${i === STEPS.length - 2 ? "gap" : ""}`}
                disabled={!reachable || (st.id === "done" && !connected.length && !noBrowser)}
                onClick={() => go(st.id)}
              >
                <span className="sp-nav-ico" style={{ background: st.color }}>
                  {st.icon}
                </span>
                <span className="sp-nav-label">{st.label}</span>
                {st.id === "browser" && !done && <span className="su-tag">{noBrowser ? "Skipped" : "Required"}</span>}
                {done && (
                  <motion.span className="su-check" initial={{ scale: 0.4, opacity: 0 }} animate={{ scale: 1, opacity: 1 }} transition={{ type: "spring", stiffness: 520, damping: 26 }}>
                    <svg width="14" height="14" viewBox="0 0 24 24">
                      <circle cx="12" cy="12" r="11" fill="#30d158" />
                      <path d="M7 12.5l3.3 3.3L17 9" fill="none" stroke="#fff" strokeWidth="2.6" strokeLinecap="round" strokeLinejoin="round" />
                    </svg>
                  </motion.span>
                )}
              </button>
            );
          })}
        </nav>
        <div className="su-side-foot">
          {order(step) <= order("downloads") ? "The tour is optional: skip it any time." : connected.length || noBrowser ? "Almost there." : "Islander switches on once your browser is connected."}
        </div>
      </aside>

      <main className="sp-main su-main">
        <div className="su-scroll">
          <AnimatePresence mode="wait" initial={false} custom={dir}>
            <motion.div
              key={step}
              className="su-page"
              custom={dir}
              initial={{ opacity: 0, x: 28 * dir }}
              animate={{ opacity: 1, x: 0, transition: { type: "spring", stiffness: 380, damping: 34 } }}
              exit={{ opacity: 0, x: -20 * dir, transition: { duration: 0.12 } }}
            >
              {step === "welcome" && <Welcome launchAtLogin={s.launchAtLogin} setLaunch={(v) => update({ launchAtLogin: v })} />}
              {step === "island" && <IslandStep aiKey={s.aiHotkey} hideKey={s.hideHotkey} />}
              {step === "move" && <MoveStep />}
              {step === "nearby" && <NearbyStep on={s.nearbySharing} set={(v) => update({ nearbySharing: v })} />}
              {step === "downloads" && <DownloadsStep />}
              {step === "browser" && <BrowserStep connected={connected} noBrowser={noBrowser} setNoBrowser={setNoBrowser} />}
              {step === "done" && <DoneStep connected={connected} />}
            </motion.div>
          </AnimatePresence>
        </div>

        <footer className="su-bar">
          {order(step) > 0 ? (
            <button className="su-btn ghost" onClick={back}>
              Back
            </button>
          ) : (
            <span />
          )}
          <div className="su-bar-right">
            {(step === "welcome" || tour) && (
              <button className="su-btn link" onClick={() => go("browser")}>
                Skip the Tour
              </button>
            )}
            <button className={`su-btn primary ${step === "done" ? "big" : ""}`} disabled={primary.disabled} onClick={primary.onClick}>
              {step === "browser" && !connected.length && !noBrowser && <span className="su-spinner" />}
              {primary.label}
            </button>
          </div>
        </footer>
      </main>
    </div>
  );
}

/* ------------------------------------------------------------------ steps */

function Head({ title, sub }: { title: string; sub: string }) {
  return (
    <header className="su-head">
      <h1 className="sp-h1">{title}</h1>
      <p className="su-sub">{sub}</p>
    </header>
  );
}

function Clip({ name, label }: { name: string; label: string }) {
  return (
    <div className="su-clip">
      <video src={`setup/${name}.mp4`} poster={`setup/${name}.jpg`} autoPlay muted loop playsInline aria-label={label} />
    </div>
  );
}

function Keys({ combo }: { combo: string }) {
  return (
    <span className="su-keys">
      {combo.split("+").map((k) => (
        <kbd key={k}>{k}</kbd>
      ))}
    </span>
  );
}

function Welcome({ launchAtLogin, setLaunch }: { launchAtLogin: boolean; setLaunch(v: boolean): void }) {
  return (
    <>
      <div className="su-hero">
        <motion.div className="su-logo" initial={{ scale: 0.8, opacity: 0 }} animate={{ scale: 1, opacity: 1 }} transition={{ type: "spring", stiffness: 260, damping: 20, delay: 0.05 }}>
          <span />
        </motion.div>
        <h1 className="su-hero-title">Welcome to Islander</h1>
        <p className="su-hero-sub">The Dynamic Island, rebuilt for Windows. Take a one-minute tour of what it can do, then connect your browser and you're done.</p>
      </div>
      <Group>
        <Row label="Open at login" hint="Start Islander when you sign in to Windows">
          <Switch on={launchAtLogin} onChange={setLaunch} />
        </Row>
      </Group>
    </>
  );
}

function IslandStep({ aiKey, hideKey }: { aiKey: string; hideKey: string }) {
  return (
    <>
      <Head title="Meet the island" sub="It lives at the top of your screen and comes alive with whatever's happening: music, calls, timers, downloads, notifications." />
      <Clip name="tour" label="The island opening and switching between its tabs" />
      <Group title="Using it">
        <Row label="Hover to open" hint="Or click it, if you turn off Expand on hover in Settings">
          <span className="su-chip">Hover</span>
        </Row>
        <Row label="Switch tabs" hint="Scroll on the island or click the tab bar under it: Controls, Weather, Timer, Shelf and more">
          <span className="su-chip">Scroll</span>
        </Row>
        {aiKey && (
          <Row label="Search or Ask" hint="Ask anything, from anywhere">
            <Keys combo={aiKey} />
          </Row>
        )}
        {hideKey && (
          <Row label="Hide or bring it back" hint="For when you need the whole screen">
            <Keys combo={hideKey} />
          </Row>
        )}
        <Row label="More options" hint="Right-click the island for Settings, moving it and more">
          <span className="su-chip">Right-click</span>
        </Row>
      </Group>
    </>
  );
}

function MoveStep() {
  return (
    <>
      <Head title="Put it where you like" sub="The island doesn't have to sit in the middle. Pick it up and drop it in a corner, or on any edge of the screen." />
      <div className="su-move" aria-hidden="true">
        <div className="su-move-screen">
          <span className="su-move-spot l" />
          <span className="su-move-spot c" />
          <span className="su-move-spot r" />
          <div className="su-move-pill" />
          <div className="su-move-cursor" />
        </div>
      </div>
      <Group title="Moving it">
        <Row label="Press and hold, then slide" hint="The island lifts. Let go near the top-left corner, the centre or the top-right corner and it snaps into place">
          <span className="su-chip">Hold</span>
        </Row>
        <Row label="Any edge of the screen" hint="Drag it to the left, right or bottom edge: it turns to fit">
          <span className="su-chip">Drag</span>
        </Row>
        <Row label="Or use the menu" hint="Right-click the island and choose Move Island…">
          <span className="su-chip">Right-click</span>
        </Row>
      </Group>
      <p className="su-note">Using several screens? Choose which one in Settings › Position & Display.</p>
    </>
  );
}

const LOCALSEND = {
  page: "https://localsend.org/download",
  ios: "https://apps.apple.com/app/id1661733229",
  android: "https://play.google.com/store/apps/details?id=org.localsend.localsend_app",
};
// QR for localsend.org/download (the phone picks its own store from there).
const QR_SIZE = 29;
const QR_PATH = "M0 0h1v1h-1zM1 0h1v1h-1zM2 0h1v1h-1zM3 0h1v1h-1zM4 0h1v1h-1zM5 0h1v1h-1zM6 0h1v1h-1zM8 0h1v1h-1zM9 0h1v1h-1zM11 0h1v1h-1zM15 0h1v1h-1zM16 0h1v1h-1zM17 0h1v1h-1zM18 0h1v1h-1zM22 0h1v1h-1zM23 0h1v1h-1zM24 0h1v1h-1zM25 0h1v1h-1zM26 0h1v1h-1zM27 0h1v1h-1zM28 0h1v1h-1zM0 1h1v1h-1zM6 1h1v1h-1zM8 1h1v1h-1zM9 1h1v1h-1zM10 1h1v1h-1zM12 1h1v1h-1zM16 1h1v1h-1zM19 1h1v1h-1zM22 1h1v1h-1zM28 1h1v1h-1zM0 2h1v1h-1zM2 2h1v1h-1zM3 2h1v1h-1zM4 2h1v1h-1zM6 2h1v1h-1zM8 2h1v1h-1zM9 2h1v1h-1zM10 2h1v1h-1zM12 2h1v1h-1zM15 2h1v1h-1zM16 2h1v1h-1zM18 2h1v1h-1zM20 2h1v1h-1zM22 2h1v1h-1zM24 2h1v1h-1zM25 2h1v1h-1zM26 2h1v1h-1zM28 2h1v1h-1zM0 3h1v1h-1zM2 3h1v1h-1zM3 3h1v1h-1zM4 3h1v1h-1zM6 3h1v1h-1zM9 3h1v1h-1zM16 3h1v1h-1zM17 3h1v1h-1zM19 3h1v1h-1zM20 3h1v1h-1zM22 3h1v1h-1zM24 3h1v1h-1zM25 3h1v1h-1zM26 3h1v1h-1zM28 3h1v1h-1zM0 4h1v1h-1zM2 4h1v1h-1zM3 4h1v1h-1zM4 4h1v1h-1zM6 4h1v1h-1zM8 4h1v1h-1zM9 4h1v1h-1zM10 4h1v1h-1zM11 4h1v1h-1zM14 4h1v1h-1zM15 4h1v1h-1zM16 4h1v1h-1zM18 4h1v1h-1zM19 4h1v1h-1zM20 4h1v1h-1zM22 4h1v1h-1zM24 4h1v1h-1zM25 4h1v1h-1zM26 4h1v1h-1zM28 4h1v1h-1zM0 5h1v1h-1zM6 5h1v1h-1zM11 5h1v1h-1zM12 5h1v1h-1zM15 5h1v1h-1zM16 5h1v1h-1zM20 5h1v1h-1zM22 5h1v1h-1zM28 5h1v1h-1zM0 6h1v1h-1zM1 6h1v1h-1zM2 6h1v1h-1zM3 6h1v1h-1zM4 6h1v1h-1zM5 6h1v1h-1zM6 6h1v1h-1zM8 6h1v1h-1zM10 6h1v1h-1zM12 6h1v1h-1zM14 6h1v1h-1zM16 6h1v1h-1zM18 6h1v1h-1zM20 6h1v1h-1zM22 6h1v1h-1zM23 6h1v1h-1zM24 6h1v1h-1zM25 6h1v1h-1zM26 6h1v1h-1zM27 6h1v1h-1zM28 6h1v1h-1zM11 7h1v1h-1zM13 7h1v1h-1zM15 7h1v1h-1zM16 7h1v1h-1zM0 8h1v1h-1zM3 8h1v1h-1zM4 8h1v1h-1zM5 8h1v1h-1zM6 8h1v1h-1zM7 8h1v1h-1zM8 8h1v1h-1zM9 8h1v1h-1zM10 8h1v1h-1zM13 8h1v1h-1zM17 8h1v1h-1zM19 8h1v1h-1zM21 8h1v1h-1zM24 8h1v1h-1zM26 8h1v1h-1zM27 8h1v1h-1zM28 8h1v1h-1zM1 9h1v1h-1zM7 9h1v1h-1zM9 9h1v1h-1zM10 9h1v1h-1zM11 9h1v1h-1zM12 9h1v1h-1zM13 9h1v1h-1zM16 9h1v1h-1zM19 9h1v1h-1zM23 9h1v1h-1zM24 9h1v1h-1zM26 9h1v1h-1zM27 9h1v1h-1zM0 10h1v1h-1zM2 10h1v1h-1zM3 10h1v1h-1zM4 10h1v1h-1zM5 10h1v1h-1zM6 10h1v1h-1zM8 10h1v1h-1zM9 10h1v1h-1zM12 10h1v1h-1zM13 10h1v1h-1zM15 10h1v1h-1zM16 10h1v1h-1zM20 10h1v1h-1zM22 10h1v1h-1zM24 10h1v1h-1zM26 10h1v1h-1zM1 11h1v1h-1zM2 11h1v1h-1zM8 11h1v1h-1zM9 11h1v1h-1zM10 11h1v1h-1zM13 11h1v1h-1zM16 11h1v1h-1zM17 11h1v1h-1zM19 11h1v1h-1zM22 11h1v1h-1zM23 11h1v1h-1zM24 11h1v1h-1zM25 11h1v1h-1zM28 11h1v1h-1zM0 12h1v1h-1zM2 12h1v1h-1zM6 12h1v1h-1zM8 12h1v1h-1zM10 12h1v1h-1zM11 12h1v1h-1zM13 12h1v1h-1zM15 12h1v1h-1zM16 12h1v1h-1zM19 12h1v1h-1zM22 12h1v1h-1zM23 12h1v1h-1zM28 12h1v1h-1zM0 13h1v1h-1zM1 13h1v1h-1zM2 13h1v1h-1zM5 13h1v1h-1zM9 13h1v1h-1zM11 13h1v1h-1zM12 13h1v1h-1zM13 13h1v1h-1zM14 13h1v1h-1zM16 13h1v1h-1zM17 13h1v1h-1zM18 13h1v1h-1zM21 13h1v1h-1zM22 13h1v1h-1zM23 13h1v1h-1zM24 13h1v1h-1zM25 13h1v1h-1zM26 13h1v1h-1zM27 13h1v1h-1zM28 13h1v1h-1zM0 14h1v1h-1zM2 14h1v1h-1zM6 14h1v1h-1zM9 14h1v1h-1zM11 14h1v1h-1zM13 14h1v1h-1zM16 14h1v1h-1zM17 14h1v1h-1zM19 14h1v1h-1zM20 14h1v1h-1zM21 14h1v1h-1zM22 14h1v1h-1zM23 14h1v1h-1zM26 14h1v1h-1zM28 14h1v1h-1zM0 15h1v1h-1zM3 15h1v1h-1zM4 15h1v1h-1zM7 15h1v1h-1zM9 15h1v1h-1zM11 15h1v1h-1zM15 15h1v1h-1zM18 15h1v1h-1zM19 15h1v1h-1zM21 15h1v1h-1zM24 15h1v1h-1zM26 15h1v1h-1zM28 15h1v1h-1zM3 16h1v1h-1zM6 16h1v1h-1zM7 16h1v1h-1zM9 16h1v1h-1zM11 16h1v1h-1zM14 16h1v1h-1zM16 16h1v1h-1zM19 16h1v1h-1zM20 16h1v1h-1zM23 16h1v1h-1zM25 16h1v1h-1zM0 17h1v1h-1zM1 17h1v1h-1zM2 17h1v1h-1zM4 17h1v1h-1zM5 17h1v1h-1zM7 17h1v1h-1zM9 17h1v1h-1zM11 17h1v1h-1zM13 17h1v1h-1zM14 17h1v1h-1zM16 17h1v1h-1zM18 17h1v1h-1zM19 17h1v1h-1zM20 17h1v1h-1zM24 17h1v1h-1zM26 17h1v1h-1zM27 17h1v1h-1zM0 18h1v1h-1zM1 18h1v1h-1zM3 18h1v1h-1zM5 18h1v1h-1zM6 18h1v1h-1zM10 18h1v1h-1zM11 18h1v1h-1zM15 18h1v1h-1zM17 18h1v1h-1zM19 18h1v1h-1zM20 18h1v1h-1zM22 18h1v1h-1zM25 18h1v1h-1zM28 18h1v1h-1zM0 19h1v1h-1zM1 19h1v1h-1zM2 19h1v1h-1zM4 19h1v1h-1zM7 19h1v1h-1zM8 19h1v1h-1zM10 19h1v1h-1zM12 19h1v1h-1zM14 19h1v1h-1zM18 19h1v1h-1zM21 19h1v1h-1zM23 19h1v1h-1zM25 19h1v1h-1zM26 19h1v1h-1zM0 20h1v1h-1zM1 20h1v1h-1zM3 20h1v1h-1zM4 20h1v1h-1zM6 20h1v1h-1zM10 20h1v1h-1zM11 20h1v1h-1zM13 20h1v1h-1zM14 20h1v1h-1zM15 20h1v1h-1zM16 20h1v1h-1zM17 20h1v1h-1zM20 20h1v1h-1zM21 20h1v1h-1zM22 20h1v1h-1zM23 20h1v1h-1zM24 20h1v1h-1zM25 20h1v1h-1zM26 20h1v1h-1zM27 20h1v1h-1zM8 21h1v1h-1zM9 21h1v1h-1zM10 21h1v1h-1zM11 21h1v1h-1zM12 21h1v1h-1zM14 21h1v1h-1zM17 21h1v1h-1zM18 21h1v1h-1zM20 21h1v1h-1zM24 21h1v1h-1zM25 21h1v1h-1zM0 22h1v1h-1zM1 22h1v1h-1zM2 22h1v1h-1zM3 22h1v1h-1zM4 22h1v1h-1zM5 22h1v1h-1zM6 22h1v1h-1zM8 22h1v1h-1zM9 22h1v1h-1zM11 22h1v1h-1zM12 22h1v1h-1zM14 22h1v1h-1zM19 22h1v1h-1zM20 22h1v1h-1zM22 22h1v1h-1zM24 22h1v1h-1zM25 22h1v1h-1zM0 23h1v1h-1zM6 23h1v1h-1zM8 23h1v1h-1zM9 23h1v1h-1zM10 23h1v1h-1zM11 23h1v1h-1zM12 23h1v1h-1zM14 23h1v1h-1zM15 23h1v1h-1zM17 23h1v1h-1zM20 23h1v1h-1zM24 23h1v1h-1zM0 24h1v1h-1zM2 24h1v1h-1zM3 24h1v1h-1zM4 24h1v1h-1zM6 24h1v1h-1zM8 24h1v1h-1zM11 24h1v1h-1zM13 24h1v1h-1zM14 24h1v1h-1zM16 24h1v1h-1zM19 24h1v1h-1zM20 24h1v1h-1zM21 24h1v1h-1zM22 24h1v1h-1zM23 24h1v1h-1zM24 24h1v1h-1zM25 24h1v1h-1zM0 25h1v1h-1zM2 25h1v1h-1zM3 25h1v1h-1zM4 25h1v1h-1zM6 25h1v1h-1zM8 25h1v1h-1zM9 25h1v1h-1zM10 25h1v1h-1zM11 25h1v1h-1zM12 25h1v1h-1zM18 25h1v1h-1zM19 25h1v1h-1zM20 25h1v1h-1zM21 25h1v1h-1zM27 25h1v1h-1zM0 26h1v1h-1zM2 26h1v1h-1zM3 26h1v1h-1zM4 26h1v1h-1zM6 26h1v1h-1zM9 26h1v1h-1zM11 26h1v1h-1zM12 26h1v1h-1zM13 26h1v1h-1zM15 26h1v1h-1zM16 26h1v1h-1zM18 26h1v1h-1zM21 26h1v1h-1zM23 26h1v1h-1zM24 26h1v1h-1zM26 26h1v1h-1zM27 26h1v1h-1zM28 26h1v1h-1zM0 27h1v1h-1zM6 27h1v1h-1zM9 27h1v1h-1zM11 27h1v1h-1zM12 27h1v1h-1zM14 27h1v1h-1zM21 27h1v1h-1zM24 27h1v1h-1zM25 27h1v1h-1zM26 27h1v1h-1zM28 27h1v1h-1zM0 28h1v1h-1zM1 28h1v1h-1zM2 28h1v1h-1zM3 28h1v1h-1zM4 28h1v1h-1zM5 28h1v1h-1zM6 28h1v1h-1zM8 28h1v1h-1zM9 28h1v1h-1zM12 28h1v1h-1zM13 28h1v1h-1zM15 28h1v1h-1zM19 28h1v1h-1zM20 28h1v1h-1zM21 28h1v1h-1zM22 28h1v1h-1z";

function NearbyStep({ on, set }: { on: boolean; set(v: boolean): void }) {
  const [info, setInfo] = useState<{ alias?: string; blocked?: boolean }>({});
  const [peers, setPeers] = useState<Peer[]>([]);
  useEffect(() => {
    let alive = true;
    const tick = () => {
      call<{ alias?: string; blocked?: boolean }>("localsend_info", undefined, { alias: "MY-PC" }).then((i) => alive && setInfo(i ?? {})).catch(() => {});
      call<Peer[]>("localsend_peers", undefined, []).then((p) => alive && setPeers(p ?? [])).catch(() => {});
    };
    tick();
    const t = setInterval(tick, 2000);
    const off = onEvent<Peer[]>("localsend://peers", (p) => alive && setPeers(p));
    return () => {
      alive = false;
      clearInterval(t);
      off();
    };
  }, []);
  const pc = info.alias || "this PC";
  const phones = peers.filter((p) => p.deviceType === "mobile");
  const found = on && phones.length > 0;

  return (
    <>
      <Head
        title="Share with your phone"
        sub="Islander has AirDrop-style sharing built in. Your phone just needs one free app, LocalSend, so it can see your PC. No account, no cable: files go straight across your Wi-Fi."
      />

      <ol className="su-guide">
        <li>
          <span className="su-guide-n">1</span>
          <div className="su-guide-body">
            <h3>Get LocalSend on your phone</h3>
            <p>Point your phone's camera at the code, or search for <b>LocalSend</b> in the App Store or Google Play. It's free, made by an open-source team, and works on iPhone and Android.</p>
            <div className="su-guide-actions">
              <button className="sp-btn" onClick={() => send("launch", { target: LOCALSEND.ios })}>App Store</button>
              <button className="sp-btn" onClick={() => send("launch", { target: LOCALSEND.android })}>Google Play</button>
            </div>
          </div>
          <button className="su-qr" onClick={() => send("launch", { target: LOCALSEND.page })} aria-label="QR code for localsend.org/download" title="localsend.org/download">
            <svg viewBox={`-2 -2 ${QR_SIZE + 4} ${QR_SIZE + 4}`} shapeRendering="crispEdges">
              <path d={QR_PATH} fill="#000" />
            </svg>
            <span>Scan me</span>
          </button>
        </li>

        <li>
          <span className="su-guide-n">2</span>
          <div className="su-guide-body">
            <h3>Open it on the same Wi-Fi</h3>
            <p>
              Keep LocalSend open on your phone while it's on the same Wi-Fi as this PC. Your PC shows up in LocalSend as <b className="su-alias">{pc}</b>.
            </p>
            <div className={`su-find ${!on ? "off" : found ? "ok" : ""}`} role="status">
              {!on ? (
                <>
                  <span className="su-find-dot" />
                  <span className="su-find-text">Nearby sharing is off</span>
                </>
              ) : found ? (
                <>
                  <svg width="18" height="18" viewBox="0 0 24 24"><circle cx="12" cy="12" r="11" fill="#30d158" /><path d="M7 12.5l3.3 3.3L17 9" fill="none" stroke="#fff" strokeWidth="2.6" strokeLinecap="round" strokeLinejoin="round" /></svg>
                  <span className="su-find-text">Found {phones.map((p) => p.alias).join(", ")}. You're ready to share.</span>
                </>
              ) : (
                <>
                  <span className="su-find-radar" />
                  <span className="su-find-text">Looking for your phone… open LocalSend on it</span>
                </>
              )}
              <Switch on={on} onChange={set} />
            </div>
            {on && info.blocked && <p className="su-guide-warn">Windows Firewall is blocking it. When Windows asks, allow Islander on private networks.</p>}
          </div>
        </li>

        <li>
          <span className="su-guide-n">3</span>
          <div className="su-guide-body">
            <h3>Send something</h3>
            <div className="su-ways">
              <div className="su-way">
                <span className="su-way-title">Phone → PC</span>
                <span>In LocalSend, tap <b>Send</b>, pick photos or files, then tap <b>{pc}</b>. The island asks first; click <b>Accept</b>. Files go to Downloads and onto the Shelf.</span>
              </div>
              <div className="su-way">
                <span className="su-way-title">PC → Phone</span>
                <span>Drag files onto the island to put them on the Shelf, then click your phone's bubble. LocalSend needs to be open on the phone to receive.</span>
              </div>
            </div>
          </div>
        </li>
      </ol>

      <div className="sp-title">What it looks like</div>
      <Clip name="airdrop" label="A phone sharing photos to the PC through the island" />
    </>
  );
}

function DownloadsStep() {
  return (
    <>
      <Head title="Downloads, live" sub="Every download shows its progress in the island, with its speed, and you can open or cancel it from there." />
      <Clip name="downloads" label="A download's progress in the island" />
      <Group title="Where downloads come from">
        <Row label="Your browser" hint="Chrome, Edge, Brave, Opera and Firefox, through the Islander extension (next step)">
          <span className="su-chip">Extension</span>
        </Row>
        <Row label="Internet Download Manager" hint="Works on its own: Islander follows IDM's downloads, nothing to set up">
          <span className="su-chip ok">Automatic</span>
        </Row>
        <Row label="Mister Download Manager" hint="Islander switches on MDM's local connection the first time it finds it">
          <span className="su-chip ok">Automatic</span>
        </Row>
      </Group>
    </>
  );
}

function BrowserStep({ connected, noBrowser, setNoBrowser }: { connected: string[]; noBrowser: boolean; setNoBrowser(v: boolean): void }) {
  const [showEscape, setShowEscape] = useState(false);
  const [confirm, setConfirm] = useState(false);
  useEffect(() => {
    const t = setTimeout(() => setShowEscape(true), ESCAPE_AFTER_MS);
    return () => clearTimeout(t);
  }, []);
  const chromium = connected.filter((b) => b !== "firefox");
  const ok = connected.length > 0;
  return (
    <>
      <Head title="Connect your browser" sub="Islander's free extension brings your browser into the island: what's playing in your tabs, with artwork and controls, live streams, and your downloads. Setup finishes once it's connected." />

      <div className={`su-link ${ok ? "ok" : ""}`}>
        <div className="su-link-end">
          <span className="su-link-ico browser">
            <Ico d="M12 21a9 9 0 1 0 0-18 9 9 0 0 0 0 18zM3.5 9h17M3.5 15h17" />
          </span>
          <span>{ok ? connected.map((b) => browserName(b as Browser)).join(", ") : "Your browser"}</span>
        </div>
        <div className="su-link-line">
          <span className="su-link-track">
            <span className="su-link-dots" />
          </span>
          <span className="su-link-fill" />
          <AnimatePresence>
            {ok && (
              <motion.span className="su-link-badge" initial={{ scale: 0.3, opacity: 0 }} animate={{ scale: 1, opacity: 1 }} exit={{ scale: 0.6, opacity: 0, transition: { duration: 0.15 } }} transition={{ type: "spring", stiffness: 420, damping: 20, delay: 0.3 }}>
                <svg width="22" height="22" viewBox="0 0 24 24">
                  <circle cx="12" cy="12" r="11" fill="#30d158" />
                  <path d="M7 12.5l3.3 3.3L17 9" fill="none" stroke="#fff" strokeWidth="2.6" strokeLinecap="round" strokeLinejoin="round" />
                </svg>
              </motion.span>
            )}
          </AnimatePresence>
        </div>
        <div className="su-link-end">
          <span className="su-link-ico isl">
            <span />
          </span>
          <span>Islander</span>
        </div>
      </div>
      <div className="su-status" role="status">
        {ok ? `Connected to ${connected.map((b) => browserName(b as Browser)).join(" and ")}.` : "Waiting for the extension to connect. Keep this window open."}
      </div>

      <Group title="Add the extension">
        <Row label="Chrome, Edge, Brave or Opera" hint={chromium.length ? `Connected: ${chromium.map((b) => browserName(b as Browser)).join(", ")}` : "From the Chrome Web Store. Edge asks once to allow extensions from other stores: click Allow"}>
          {chromium.length ? <span className="sp-badge ok">Connected</span> : <button className="sp-btn primary" onClick={() => send("launch", { target: STORE.chrome })}>Add to Chrome</button>}
        </Row>
        <Row label="Firefox" hint={connected.includes("firefox") ? "Connected" : "From Firefox Add-ons"}>
          {connected.includes("firefox") ? <span className="sp-badge ok">Connected</span> : <button className="sp-btn primary" onClick={() => send("launch", { target: STORE.firefox })}>Add to Firefox</button>}
        </Row>
      </Group>
      <p className="su-note">After adding it, the extension connects by itself within a few seconds. Use another browser too? Add it there as well, any time from Settings › About.</p>

      <AnimatePresence>
        {showEscape && !ok && (
          <motion.div className="su-escape" initial={{ opacity: 0, y: 6 }} animate={{ opacity: 1, y: 0 }}>
            {!confirm ? (
              <button className="su-btn link small" onClick={() => setConfirm(true)}>
                My browser isn't listed
              </button>
            ) : (
              <div className="su-escape-card" ref={(el) => el?.scrollIntoView({ behavior: "smooth", block: "nearest" })}>
                <p>Islander will start without browser features: no tabs from your browser in the island and no browser downloads. Spotify and other apps still show up, and you can add the extension later from Settings › About.</p>
                <div className="su-escape-actions">
                  <button className="sp-btn" onClick={() => setConfirm(false)}>
                    Keep Waiting
                  </button>
                  <button className="sp-btn primary" onClick={() => setNoBrowser(true)} disabled={noBrowser}>
                    {noBrowser ? "Okay: press Continue" : "Continue Without It"}
                  </button>
                </div>
              </div>
            )}
          </motion.div>
        )}
      </AnimatePresence>
    </>
  );
}

function DoneStep({ connected }: { connected: string[] }) {
  return (
    <div className="su-done">
      <motion.div className="su-done-check" initial={{ scale: 0.5, opacity: 0 }} animate={{ scale: 1, opacity: 1 }} transition={{ type: "spring", stiffness: 300, damping: 18 }}>
        <svg width="64" height="64" viewBox="0 0 24 24">
          <circle cx="12" cy="12" r="11" fill="#30d158" />
          <motion.path d="M7 12.5l3.3 3.3L17 9" fill="none" stroke="#fff" strokeWidth="2.4" strokeLinecap="round" strokeLinejoin="round" initial={{ pathLength: 0 }} animate={{ pathLength: 1 }} transition={{ delay: 0.25, duration: 0.45, ease: "easeOut" }} />
        </svg>
      </motion.div>
      <h1 className="su-hero-title">You're all set</h1>
      <p className="su-hero-sub">
        {connected.length ? `Islander is connected to ${connected.map((b) => browserName(b as Browser)).join(" and ")}. ` : ""}
        Click Start Islander and the island appears at the top of your screen. Hover it to say hello.
      </p>
      <Group>
        <Row label="Change anything later" hint="Right-click the island and choose Settings…">
          <span className="su-chip">Settings</span>
        </Row>
      </Group>
    </div>
  );
}
