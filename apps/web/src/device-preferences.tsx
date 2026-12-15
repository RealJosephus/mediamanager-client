import { createContext, useContext, useLayoutEffect, useState, useSyncExternalStore, type ReactNode } from 'react';

// Standalone playback runs without a library worker, including when there are no accounts.
function useDeviceChoice<T extends string>(key: string, choices: readonly [T, ...T[]]) {
  const [value, setValue] = useState<T>(() => {
    try {
      const saved = localStorage.getItem(key);
      return choices.find(choice => choice === saved) ?? choices[0];
    } catch { return choices[0]; }
  });
  const [failed, setFailed] = useState(false);
  function update(next: T) {
    setValue(next);
    try { localStorage.setItem(key, next); setFailed(false); }
    catch { setFailed(true); }
  }
  return { value, update, failed };
}

const systemMotion = matchMedia('(prefers-reduced-motion: reduce)');
function watchMotion(changed: () => void) {
  systemMotion.addEventListener('change', changed);
  return () => systemMotion.removeEventListener('change', changed);
}

function usePreferences() {
  const automatic = useDeviceChoice('mediamanager.autoFullscreen', ['false', 'true']);
  const direction = useDeviceChoice('mediamanager.fullscreenOrientation', ['auto', 'landscape', 'portrait']);
  const motion = useDeviceChoice('mediamanager.reduceMotion', ['system', 'on', 'off']);
  const systemReduced = useSyncExternalStore(watchMotion, () => systemMotion.matches);
  const reduced = motion.value === 'system' ? systemReduced : motion.value === 'on';
  useLayoutEffect(() => {
    document.documentElement.toggleAttribute('data-reduced-motion', reduced);
  }, [reduced]);
  return { automatic, direction, motion, reduced };
}

const Preferences = createContext<ReturnType<typeof usePreferences> | null>(null);

export function DevicePreferences({ children }: { children: ReactNode }) {
  const value = usePreferences();
  return <Preferences.Provider value={value}>{children}</Preferences.Provider>;
}

export function useDevicePreferences() {
  const value = useContext(Preferences);
  if (!value) throw new Error('Missing device preferences');
  return value;
}
