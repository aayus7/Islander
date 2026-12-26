import { useEffect, useState, type RefObject } from "react";
import { bridge } from "../bridge";

// "The pointer left the island", straight from Windows. One subscription for everyone.
const leaveCbs = new Set<() => void>();
let subscribed = false;
function onIslandLeave(cb: () => void) {
  if (!subscribed) {
    subscribed = true;
    bridge.onHover((inside) => {
      if (!inside) leaveCbs.forEach((f) => f());
    });
  }
  leaveCbs.add(cb);
  return () => void leaveCbs.delete(cb);
}

/**
 * Is the pointer over this element? Doesn't trust `pointerleave` alone (as Motion's
 * whileHover does): that event goes missing when a button is disabled under the pointer (a
 * track change briefly turns off next/previous), or when the pointer leaves so fast that
 * the island's window turns click-through first. Then the button stayed lit. So while it's
 * lit, every pointer move is checked against its bounds, and leaving the island ends it.
 */
export function usePointerOver(ref: RefObject<HTMLElement | null>) {
  const [over, setOver] = useState(false);
  useEffect(() => {
    const el = ref.current;
    if (!el) return;
    const enter = (e: PointerEvent) => {
      if (e.pointerType !== "touch") setOver(true);
    };
    el.addEventListener("pointerenter", enter);
    return () => el.removeEventListener("pointerenter", enter);
  }, [ref]);
  useEffect(() => {
    if (!over) return;
    const off = () => setOver(false);
    const move = (e: PointerEvent) => {
      const r = ref.current?.getBoundingClientRect();
      if (!r || e.clientX < r.left || e.clientX > r.right || e.clientY < r.top || e.clientY > r.bottom) off();
    };
    const el = ref.current;
    el?.addEventListener("pointerleave", off);
    window.addEventListener("pointermove", move, true);
    document.documentElement.addEventListener("pointerleave", off);
    window.addEventListener("blur", off);
    const offIsland = onIslandLeave(off);
    return () => {
      el?.removeEventListener("pointerleave", off);
      window.removeEventListener("pointermove", move, true);
      document.documentElement.removeEventListener("pointerleave", off);
      window.removeEventListener("blur", off);
      offIsland();
    };
  }, [over, ref]);
  return over;
}
