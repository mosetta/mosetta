import { useEffect, useState } from 'react';
import { useForceRerender } from './useForceRerender';

export function useLocalStorageKey<T>(key: string, initialValue: T) {
  const [firstRender, setFirstRender] = useState(true);
  const { rerender } = useForceRerender(key);

  function setValueToStorage(value: T) {
    const serialized = JSON.stringify(value);

    localStorage.setItem(key, serialized);

    return serialized;
  }

  function getValueFromStorage(): T {
    let rawValue = localStorage.getItem(key);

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
    setValue: (value: T) => {
      setValueToStorage(value);
      rerender(key);
    },
  };
}
