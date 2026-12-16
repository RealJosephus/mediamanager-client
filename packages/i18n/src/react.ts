import { useCallback, useEffect, useMemo, useSyncExternalStore } from 'react';
import { useTranslation } from 'react-i18next';
import {
  applyLocaleEnvironment, createMediaCollator, formatDateShort, formatNumber, formatWallClockTime,
  i18n, message, resolveCjkGlyphVariant, resolveFormatLocale, resolveMetadataLocale, resolveUiLocale,
  preferredTracks, systemLocale, textDirection, type HourCyclePreference, type TrackPreferences,
} from './index.ts';

function useInterfaceLanguage() {
  const { i18n: instance } = useTranslation('common', { i18n, useSuspense: false });
  return instance.resolvedLanguage ?? instance.language;
}

export function useInterfaceDirection() {
  return textDirection(useInterfaceLanguage());
}

export function useMessages() {
  const language = useInterfaceLanguage();
  return useCallback(
    ((key: Parameters<typeof message>[0], ...args: unknown[]) =>
      (message as (k: Parameters<typeof message>[0], ...a: unknown[]) => string)(key, ...args)) as typeof message,
    [language],
  );
}

export interface LocalePreferenceInputs extends TrackPreferences {
  readonly ready?: boolean;
  readonly formatLocale: string;
  readonly hourCycle: HourCyclePreference;
  readonly metadataLocale: string;
  readonly collatorLocale: string;
  readonly cjkGlyphVariant: string;
}

const observers = new Set<() => void>();
// Local media and private browser windows can render before the preference store opens.
const initialLocale = systemLocale();
let device = { formatLocale: initialLocale, hourCycle: 'auto' as HourCyclePreference,
  collator: createMediaCollator(undefined, initialLocale), cjk: resolveCjkGlyphVariant(undefined, undefined, initialLocale) };
function observeDevice(update: () => void) {
  observers.add(update);
  return () => { observers.delete(update); };
}
export function deviceFormats() { return device; }
export function useDeviceFormats() { return useSyncExternalStore(observeDevice, deviceFormats); }
export function mediaOrder() { return device.collator; }
let trackDefaults: TrackPreferences | undefined;
export function deviceTrackPreferences() { return trackDefaults; }
export async function applyDecoderTracks(
  tracks: readonly { kind: 'audio' | 'subtitle'; id: number; language?: string | null; selected: boolean; forced?: boolean }[],
  select: (kind: 'audio' | 'subtitle', id: number) => Promise<void>, offId: number,
) {
  const desired = preferredTracks(tracks.map(track => ({ ...track, index: track.id, default: track.selected })), trackDefaults);
  for (const kind of ['audio', 'subtitle'] as const) {
    const id = desired[kind];
    if (id === undefined) continue;
    const next = kind === 'subtitle' && id === -1 ? offId : id;
    const selected = tracks.find(track => track.kind === kind && track.selected);
    if ((selected?.id ?? offId) !== next) await select(kind, next);
  }
}

export function useAppliedLocales(preferences: LocalePreferenceInputs) {
  const { i18n: instance } = useTranslation('common', { i18n, useSuspense: false });
  const activeUi = resolveUiLocale(preferences.uiLocale);
  useEffect(() => {
    if (preferences.ready !== false) trackDefaults = preferences;
  }, [preferences]);
  useEffect(() => {
    if (preferences.ready === false) return;
    const formatLocale = resolveFormatLocale(preferences.formatLocale, activeUi);
    const collator = createMediaCollator(preferences.collatorLocale, activeUi);
    const cjk = resolveCjkGlyphVariant(preferences.cjkGlyphVariant, preferences.collatorLocale, activeUi);
    if (device.formatLocale !== formatLocale || device.hourCycle !== preferences.hourCycle || device.cjk !== cjk ||
        device.collator.resolvedOptions().locale !== collator.resolvedOptions().locale) {
      device = { formatLocale, hourCycle: preferences.hourCycle, collator, cjk };
      for (const update of observers) update();
    }
    void applyLocaleEnvironment({
      uiLocale: preferences.uiLocale,
      collatorLocale: preferences.collatorLocale,
      cjkGlyphVariant: preferences.cjkGlyphVariant,
    });
  }, [activeUi, preferences.ready, preferences.uiLocale, preferences.formatLocale, preferences.hourCycle, preferences.collatorLocale, preferences.cjkGlyphVariant]);

  const resolvedLanguage = instance.resolvedLanguage ?? activeUi;
  return useMemo(() => {
    const formatLocale = resolveFormatLocale(preferences.formatLocale, activeUi);
    const metadataLocale = resolveMetadataLocale(preferences.metadataLocale, activeUi);
    const cjk = resolveCjkGlyphVariant(preferences.cjkGlyphVariant, preferences.collatorLocale, activeUi);
    const collator = createMediaCollator(preferences.collatorLocale, activeUi);
    return {
      uiLocale: activeUi,
      resolvedLanguage,
      direction: textDirection(activeUi),
      formatLocale,
      hourCycle: preferences.hourCycle,
      metadataLocale,
      cjk,
      collator,
      formatTime: (value: Date | number) => formatWallClockTime(value, preferences.formatLocale, preferences.hourCycle, activeUi),
      formatDate: (value: Date | number | string) => formatDateShort(value, preferences.formatLocale, activeUi),
      formatNumber: (value: number) => formatNumber(value, preferences.formatLocale, activeUi),
    };
  }, [
    activeUi, resolvedLanguage, preferences.formatLocale, preferences.hourCycle,
    preferences.metadataLocale, preferences.collatorLocale, preferences.cjkGlyphVariant,
  ]);
}
