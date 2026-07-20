import { useEffect, useState } from 'react';

export const SEARCH_DEBOUNCE_MS = 300;

/** Debounce a value by delayMs (default 300ms). Suitable for search inputs. */
export function useDebouncedValue<T>(value: T, delayMs: number = SEARCH_DEBOUNCE_MS): T {
  const [debounced, setDebounced] = useState(value);

  useEffect(() => {
    const timer = window.setTimeout(() => setDebounced(value), delayMs);
    return () => window.clearTimeout(timer);
  }, [value, delayMs]);

  return debounced;
}
