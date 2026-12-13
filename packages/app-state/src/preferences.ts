import type { PreferenceName, PreferenceValue } from '@mediamanager/sqlite-engine';
import { useEffect, useRef, useState } from 'react';

export interface PreferenceStore {
  readPreference(name: PreferenceName): Promise<string | null>;
  writePreference(name: PreferenceName, value: string | null): Promise<void>;
}

/** A slow initial read cannot replace a choice made while the view was opening. */
export function usePreference<K extends PreferenceName>(store: PreferenceStore, name: K, fallback: PreferenceValue<K>) {
  const [value, setValue] = useState<PreferenceValue<K>>();
  const [failed, setFailed] = useState(false), [loaded, setLoaded] = useState(false);
  const revision = useRef(0);
  const saving = useRef(Promise.resolve());
  useEffect(() => {
    const request = ++revision.current;
    setLoaded(false); setFailed(false); setValue(undefined);
    void store.readPreference(name).then(saved => {
      if (request === revision.current && saved != null) setValue(saved as PreferenceValue<K>);
    }, () => {
      if (request === revision.current) setFailed(true);
    }).finally(() => { if (request === revision.current) setLoaded(true); });
    return () => { ++revision.current; };
  }, [store, name]);

  function update(next: PreferenceValue<K>) {
    const request = ++revision.current;
    setValue(next); setLoaded(true); setFailed(false);
    saving.current = saving.current.then(() => store.writePreference(name, next)).catch(() => {
      if (request === revision.current) setFailed(true);
    });
  }
  return { value: value ?? fallback, update, loaded, failed };
}
