import { useEffect, useState } from "react";

/**
 * The current time, refreshed `every` so many milliseconds while `active`. A timer's elapsed time is always
 * worked out from its stored start and this clock, never counted up, so it is right after a
 * reload or a sleeping laptop too.
 */
export function useNow(active = true, every = 1000): number {
  const [now, setNow] = useState(Date.now);
  useEffect(() => {
    if (!active) return;
    setNow(Date.now());
    const timer = setInterval(() => setNow(Date.now()), every);
    return () => clearInterval(timer);
  }, [active, every]);
  return now;
}

/** The current time to the minute, for "4 Min Ago". */
export function useMinute(): number {
  return useNow(true, 30_000);
}
