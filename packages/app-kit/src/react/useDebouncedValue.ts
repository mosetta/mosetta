// SSR-safe debounced value hook.
import { useEffect, useState } from 'react';

/** Returns a value that updates only after `delayMs` milliseconds have elapsed without further changes. */
export function useDebouncedValue<T>(value: T, delayMs: number): T {
  const [debounced, setDebounced] = useState<T>(value);

  useEffect(() => {
    if (delayMs <= 0) {
      setDebounced(value);
      return;
    }
    const timer = setTimeout(() => {
      setDebounced(value);
    }, delayMs);
    return () => {
      clearTimeout(timer);
    };
  }, [value, delayMs]);

  return delayMs <= 0 ? value : debounced;
}
