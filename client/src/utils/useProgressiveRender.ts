import { useEffect, useState } from 'react';

/**
 * Incrementally reveals large lists across animation frames so mobile route
 * transitions paint immediately without blocking the main thread on initial mount.
 */
export function useProgressiveRender(
  totalCount: number,
  initialBatch = 8,
  chunkSize = 10,
  immediate = false
): number {
  const [visibleCount, setVisibleCount] = useState<number>(initialBatch);

  useEffect(() => {
    if (immediate || totalCount <= initialBatch) return;

    let cancelled = false;
    let rafId = 0;

    const step = () => {
      if (cancelled) return;
      let shouldContinue = false;
      setVisibleCount((prev) => {
        const base = prev < initialBatch ? initialBatch : prev;
        const next = Math.min(totalCount, base + chunkSize);
        shouldContinue = next < totalCount;
        return next;
      });
      if (shouldContinue && !cancelled) {
        rafId = window.requestAnimationFrame(step);
      }
    };

    rafId = window.requestAnimationFrame(step);
    return () => {
      cancelled = true;
      if (rafId) window.cancelAnimationFrame(rafId);
    };
  }, [totalCount, initialBatch, chunkSize, immediate]);

  if (immediate || totalCount <= initialBatch) return totalCount;
  return Math.min(totalCount, Math.max(initialBatch, visibleCount));
}
