"use client";

import { useCallback, useEffect, useRef, useState } from "react";

/**
 * Poll `fetcher` until `isDone(data)`.
 *
 * Survives transient failures: the last good payload stays on screen, the interval
 * backs off, and a hard error surfaces only when there is nothing to show. The timer
 * is cleared on unmount, so navigating away can never strand a loop polling for the
 * life of the tab.
 */
export type PollingOptions<T> = {
  intervalMs?: number;
  isDone?: (data: T) => boolean;
  maxFailures?: number;
};

export type Polling<T> = {
  data: T | null;
  error: Error | null;
  warning: string | null;
  refresh: () => Promise<void>;
};

// Module-level so the default is the same function on every render: an inline default
// would give `tick` new deps each render, re-running the effect and re-fetching in a loop.
const alwaysDone = () => true;

export function usePolling<T>(
  fetcher: () => Promise<T>,
  { intervalMs = 2000, isDone = alwaysDone, maxFailures = 10 }: PollingOptions<T> = {},
): Polling<T> {
  const [data, setData] = useState<T | null>(null);
  const [error, setError] = useState<Error | null>(null); // hard: nothing renderable
  const [warning, setWarning] = useState<string | null>(null); // soft: stale data still shown
  const timer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const alive = useRef(true);
  const failures = useRef(0);
  const lastGood = useRef<T | null>(null);

  // `tick` reschedules itself through setTimeout; the self-reference is read when the
  // timer fires, long after the declaration, so the compiler's ordering check does not apply.
  /* eslint-disable react-hooks/immutability */
  const tick = useCallback(async (): Promise<void> => {
    try {
      const next = await fetcher();
      if (!alive.current) return;
      lastGood.current = next;
      failures.current = 0;
      setData(next);
      setWarning(null);
      setError(null);
      if (!isDone(next)) timer.current = setTimeout(tick, intervalMs);
    } catch (thrown) {
      if (!alive.current) return;
      const err = thrown instanceof Error ? thrown : new Error(String(thrown));
      failures.current += 1;
      if (!lastGood.current || failures.current > maxFailures) setError(err);
      else {
        setWarning(`Live updates interrupted (${err.message}) — retrying…`);
        timer.current = setTimeout(tick, Math.min(intervalMs * (failures.current + 1), 10000));
      }
    }
  }, [fetcher, intervalMs, isDone, maxFailures]);
  /* eslint-enable react-hooks/immutability */

  useEffect(() => {
    alive.current = true;
    tick();
    return () => {
      alive.current = false;
      if (timer.current) clearTimeout(timer.current);
    };
  }, [tick]);

  return { data, error, warning, refresh: tick };
}
