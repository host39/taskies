import { overall, useSync, useSyncState } from "@web/sync/hooks";
import { type RefObject, useEffect, useState } from "react";
import { LuRefreshCw } from "react-icons/lu";

/** How far a pull must go, in pixels, before letting go syncs. */
const THRESHOLD = 64;

/** How far the pull is dragged, for a finger moved `moved` pixels: slower the further it goes. */
export function pullDistance(moved: number): number {
  return moved <= 0 ? 0 : Math.min(THRESHOLD * 1.5, moved / 2);
}

/**
 * Pull down at the top of the page to sync every account, on phones: the arrow turns with the
 * pull and spins until that sync is done. Nothing shows without an account.
 */
export function PullToSync({ target }: { target: RefObject<HTMLElement | null> }) {
  const sync = useSync();
  const { accounts, status } = useSyncState();
  const summary = overall(accounts.map((account) => status[account.id]?.status ?? "syncing"));
  const [pull, setPull] = useState(0);
  const [waiting, setWaiting] = useState(false);
  const active = sync !== null && summary !== null;

  useEffect(() => {
    const element = target.current;
    if (!element || !sync || !active) return;
    let start: number | null = null;
    let distance = 0;
    const down = (event: TouchEvent) => {
      start = element.scrollTop <= 0 ? (event.touches[0]?.clientY ?? null) : null;
    };
    const move = (event: TouchEvent) => {
      if (start === null) return;
      distance = pullDistance((event.touches[0]?.clientY ?? start) - start);
      setPull(distance);
    };
    const up = () => {
      if (start !== null && distance >= THRESHOLD) {
        setWaiting(true);
        void sync.runAll(true).finally(() => setWaiting(false));
      }
      start = null;
      distance = 0;
      setPull(0);
    };
    element.addEventListener("touchstart", down, { passive: true });
    element.addEventListener("touchmove", move, { passive: true });
    element.addEventListener("touchend", up);
    element.addEventListener("touchcancel", up);
    return () => {
      element.removeEventListener("touchstart", down);
      element.removeEventListener("touchmove", move);
      element.removeEventListener("touchend", up);
      element.removeEventListener("touchcancel", up);
    };
  }, [target, sync, active]);

  const spinning = waiting;
  if (!active || (pull === 0 && !spinning)) return null;
  return (
    <div
      role="status"
      aria-label={spinning ? "Syncing" : "Pull to sync"}
      className="pointer-events-none fixed inset-x-0 z-30 flex justify-center md:hidden"
      style={{ top: `calc(var(--safe-top) + ${Math.max(pull, spinning ? THRESHOLD / 2 : 0)}px)` }}
    >
      <span className="flex size-9 items-center justify-center rounded-full bg-canvas text-accent-text shadow-md">
        <LuRefreshCw
          aria-hidden
          size={18}
          className={spinning ? "animate-spin [animation-duration:1s]" : undefined}
          style={spinning ? undefined : { transform: `rotate(${(pull / THRESHOLD) * 270}deg)` }}
        />
      </span>
    </div>
  );
}
