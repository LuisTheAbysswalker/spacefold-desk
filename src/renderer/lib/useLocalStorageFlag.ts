import { useCallback, useState } from 'react';

function readStoredFlag(key: string, defaultValue: boolean): boolean {
  try {
    if (typeof window === 'undefined' || !window.localStorage) {
      return defaultValue;
    }
    const raw = window.localStorage.getItem(key);
    if (raw === 'true') {
      return true;
    }
    if (raw === 'false') {
      return false;
    }
    return defaultValue;
  } catch {
    return defaultValue;
  }
}

function writeStoredFlag(key: string, value: boolean): void {
  try {
    if (typeof window !== 'undefined' && window.localStorage) {
      window.localStorage.setItem(key, value ? 'true' : 'false');
    }
  } catch {
    // Ignore storage quota or restricted context errors
  }
}

export type SetLocalStorageFlag = (next: boolean | ((prev: boolean) => boolean)) => void;

export function useLocalStorageFlag(
  key: string,
  defaultValue: boolean,
): readonly [boolean, SetLocalStorageFlag] {
  const [value, setValue] = useState<boolean>(() => readStoredFlag(key, defaultValue));

  const setFlag = useCallback<SetLocalStorageFlag>(
    (next) => {
      setValue((prev) => {
        const resolved = typeof next === 'function' ? next(prev) : next;
        writeStoredFlag(key, resolved);
        return resolved;
      });
    },
    [key],
  );

  return [value, setFlag] as const;
}
