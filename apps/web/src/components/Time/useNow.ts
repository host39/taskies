import { useEffect, useState } from "react";

/**
 * The current time, refreshed once a second while `active`. A timer's elapsed time is always
 * worked out from its stored start and this clock, never counted up, so it is right after a
 * reload or a sleeping laptop too.
 */
export function useNow(active = true): number {
  const [now, setNow] = useState(Date.now);
  useEffect(() => {
    if (!active) return;
    setNow(Date.now());
    const timer = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(timer);
  }, [active]);
  return now;
}
