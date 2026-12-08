import { useEffect, useState } from "react";

/** The time now, ticking every `everyMs` (a second by default) while `enabled`. */
export function useNow(enabled: boolean, everyMs = 1000) {
  const [now, setNow] = useState(Date.now);
  useEffect(() => {
    if (!enabled) return;
    const timer = setInterval(() => setNow(Date.now()), everyMs);

    return () => clearInterval(timer);
  }, [enabled, everyMs]);

  return now;
}

/**
 * The time now for a render that shows days, hours or minutes: it moves on once a minute, so a
 * page left open keeps comparing against the right time without re-rendering every second.
 */
export function useMinute() {
  return useNow(true, 60_000);
}
