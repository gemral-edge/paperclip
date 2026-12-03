/**
 * useUIOrder — remembers a drag-and-drop order in this browser (localStorage).
 *
 * Usage:
 *   const [order, setOrder] = useUIOrder('pipeline.tabs', DEFAULT_TABS);
 */

import { useState, useCallback } from 'react';

// Shared between instances of the same key in one tab
const memCache = new Map<string, string[]>();

/**
 * key must be unique per drag-drop list.
 * defaultOrder: used until the user reorders; items added later are appended.
 */
export function useUIOrder<T extends string>(
  key: string,
  defaultOrder: T[],
): [T[], (newOrder: T[]) => void] {
  const [order, setOrderState] = useState<T[]>(() => {
    if (memCache.has(key)) return memCache.get(key) as T[];
    try {
      const raw = localStorage.getItem(`ui_order:${key}`);
      if (raw) {
        const parsed = JSON.parse(raw) as T[];
        const valid = defaultOrder.filter(d => parsed.includes(d));
        const extra = defaultOrder.filter(d => !parsed.includes(d));
        const merged = [...valid.sort((a, b) => parsed.indexOf(a) - parsed.indexOf(b)), ...extra];
        memCache.set(key, merged);
        return merged;
      }
    } catch { /* ignore */ }
    return defaultOrder;
  });

  const setOrder = useCallback((newOrder: T[]) => {
    setOrderState(newOrder);
    memCache.set(key, newOrder);
    try {
      localStorage.setItem(`ui_order:${key}`, JSON.stringify(newOrder));
    } catch { /* ignore */ }
  }, [key]);

  return [order, setOrder];
}
