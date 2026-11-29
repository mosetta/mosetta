import { useEffect, useState } from 'react';
import { useForceRerender } from './useForceRerender';

/**
 * A value kept in the browser's local storage — an arrangement or a preference, never content.
 *
 * The store is taken from the WINDOW this component renders in, not from the bare global: a host
 * may run a tree in another realm (the editor previews a block; a test drives a jsdom window it
 * did not publish globally), and a bare `localStorage` reference is then a ReferenceError instead
 * of a preference. Where there is no window at all — a server render — the initial value stands
 * and nothing is written; the first client render agrees with it, so hydration is unaffected.
 */
export interface ILocalStorageState<T> {
  readonly value: T;
  readonly setValue: (value: T) => void;
}

function storage(): Storage | null {
  try {
    return typeof window === 'undefined' ? null : window.localStorage;
  } catch {
    // fallback: a document that denies storage (sandboxed iframe, blocked cookies) falls back to initialValue
    return null;
  }
}

export function useLocalStorageKey<T>(key: string, initialValue: T): ILocalStorageState<T> {
  const [firstRender, setFirstRender] = useState(true);
  const { rerender } = useForceRerender(key);

  function setValueToStorage(value: T): string {
    const serialized = JSON.stringify(value);

    storage()?.setItem(key, serialized);

    return serialized;
  }

  function getValueFromStorage(): T {
    let rawValue = storage()?.getItem(key);

    if (!rawValue) {
      rawValue = setValueToStorage(initialValue);
    }

    return JSON.parse(rawValue) as T;
  }

  useEffect(() => {
    setFirstRender(false);
    rerender(key);
  }, []);

  return {
    value: firstRender
      ? initialValue
      : getValueFromStorage(),
    setValue: (value: T): void => {
      setValueToStorage(value);
      rerender(key);
    },
  };
}
