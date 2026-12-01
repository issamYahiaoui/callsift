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
export function usePolling(
  fetcher,
  { intervalMs = 2000, isDone = () => true, maxFailures = 10 } = {},
) {
  const [data, setData] = useState(null);
  const [error, setError] = useState(null); // hard: nothing renderable
  const [warning, setWarning] = useState(null); // soft: stale data still shown
  const timer = useRef(null);
  const alive = useRef(true);
  const failures = useRef(0);
  const lastGood = useRef(null);

  // `tick` reschedules itself through setTimeout; the self-reference is read when the
  // timer fires, long after the declaration, so the compiler's ordering check does not apply.
  /* eslint-disable react-hooks/immutability */
  const tick = useCallback(async () => {
    try {
      const next = await fetcher();
      if (!alive.current) return;
      lastGood.current = next;
      failures.current = 0;
      setData(next);
      setWarning(null);
      setError(null);
      if (!isDone(next)) timer.current = setTimeout(tick, intervalMs);
    } catch (err) {
      if (!alive.current) return;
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
