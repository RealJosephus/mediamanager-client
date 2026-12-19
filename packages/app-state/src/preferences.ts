import type { PreferenceName, PreferenceValue } from '@mediamanager/sqlite-engine';
import { useEffect, useRef, useState } from 'react';

export interface PreferenceStore {
  readPreference(name: PreferenceName): Promise<string | null>;
  writePreference(name: PreferenceName, value: string | null): Promise<void>;
}

export const discoveryOrders = ['day', 'week', 'popular', 'release'] as const;

/** A slow initial read cannot replace a choice made while the view was opening. */
export function usePreference<K extends PreferenceName>(store: PreferenceStore | null | undefined, name: K, fallback: PreferenceValue<K>) {
  const [value, setValue] = useState<PreferenceValue<K>>();
  const [failed, setFailed] = useState(false), [loaded, setLoaded] = useState(false);
  const revision = useRef(0);
  const saving = useRef(Promise.resolve());
  useEffect(() => {
    const request = ++revision.current;
    setLoaded(false); setFailed(false); setValue(undefined);
    if (!store) return () => { ++revision.current; };
    void store.readPreference(name).then(saved => {
      if (request === revision.current && saved != null) setValue(saved as PreferenceValue<K>);
    }, () => {
      if (request === revision.current) setFailed(true);
    }).finally(() => { if (request === revision.current) setLoaded(true); });
    return () => { ++revision.current; };
  }, [store, name]);

  function update(next: PreferenceValue<K>) {
    if (!store) return;
    const request = ++revision.current;
    setValue(next); setLoaded(true); setFailed(false);
    saving.current = saving.current.then(() => store.writePreference(name, next)).catch(() => {
      if (request === revision.current) setFailed(true);
    });
  }
  return { value: value ?? fallback, update, loaded, failed, configured: value !== undefined };
}

export function useVideoPreferences(store: PreferenceStore | null | undefined, television: boolean) {
  const cinema = usePreference(store, 'cinema_mode', 'false');
  const poster = usePreference(store, television ? 'detail_poster_tv' : 'detail_poster', television ? 'false' : 'true');
  const showFinish = usePreference(store, 'detail_end_time', 'true');
  const showMedia = usePreference(store, 'detail_media_info', 'true');
  const spoilerBlur = usePreference(store, 'spoiler_blur_synopsis', 'false');
  return { cinema, poster, showFinish, showMedia, spoilerBlur };
}

/** Bind all 5 decoupled language, formatting, discovery, track, and collation/CJK dimensions to SQLite. */
export function useLocalePreferences(store: PreferenceStore | null | undefined) {
  const uiLocale = usePreference(store, 'ui_locale', 'system');
  const formatLocale = usePreference(store, 'format_locale', 'follow-ui');
  const hourCycle = usePreference(store, 'hour_cycle', 'auto');
  const metadataLocale = usePreference(store, 'metadata_locale', 'follow-ui');
  const audioLanguage = usePreference(store, 'audio_language_pref', 'original');
  const subtitleLanguage = usePreference(store, 'subtitle_language_pref', 'follow-ui');
  const subtitleMode = usePreference(store, 'subtitle_mode', 'Default');
  const collatorLocale = usePreference(store, 'collator_locale', 'follow-ui');
  const cjkGlyphVariant = usePreference(store, 'cjk_glyph_variant', 'auto');
  const failed = uiLocale.failed || formatLocale.failed || hourCycle.failed || metadataLocale.failed
    || audioLanguage.failed || subtitleLanguage.failed || subtitleMode.failed || collatorLocale.failed
    || cjkGlyphVariant.failed;
  return {
    uiLocale,
    formatLocale,
    hourCycle,
    metadataLocale,
    audioLanguage,
    subtitleLanguage,
    subtitleMode,
    collatorLocale,
    cjkGlyphVariant,
    failed,
    values: {
      ready: uiLocale.loaded && formatLocale.loaded && collatorLocale.loaded && cjkGlyphVariant.loaded && hourCycle.loaded
        && audioLanguage.loaded && subtitleLanguage.loaded && subtitleMode.loaded,
      preferAudio: audioLanguage.configured,
      preferSubtitles: subtitleLanguage.configured || subtitleMode.configured,
      uiLocale: uiLocale.value,
      formatLocale: formatLocale.value,
      hourCycle: hourCycle.value,
      metadataLocale: metadataLocale.value,
      audioLanguage: audioLanguage.value,
      subtitleLanguage: subtitleLanguage.value,
      subtitleMode: subtitleMode.value,
      collatorLocale: collatorLocale.value,
      cjkGlyphVariant: cjkGlyphVariant.value,
    },
  };
}
