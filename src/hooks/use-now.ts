"use client";

import { useEffect, useState } from "react";

/**
 * The wall clock, re-read every `intervalMs`. Render code reads the time from
 * here, not from `Date.now()`: a render must give the same result each time.
 */
export function useNow(intervalMs = 1000): number {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    const id = setInterval(() => setNow(Date.now()), intervalMs);
    return () => clearInterval(id);
  }, [intervalMs]);
  return now;
}
