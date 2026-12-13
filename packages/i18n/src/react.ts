import { useCallback, useEffect, useMemo } from 'react';
import { useTranslation } from 'react-i18next';
import {
  applyLocaleEnvironment, createMediaCollator, formatDateShort, formatNumber, formatWallClockTime,
  i18n, message, resolveCjkGlyphVariant, resolveFormatLocale, resolveMetadataLocale, resolveUiLocale,
  textDirection, type HourCyclePreference,
} from './index.ts';

export function useMessages() {
  const { i18n: instance } = useTranslation('common', { i18n, useSuspense: false });
  const language = instance.resolvedLanguage ?? instance.language;
  return useCallback(
    ((key: Parameters<typeof message>[0], ...args: unknown[]) =>
      (message as (k: Parameters<typeof message>[0], ...a: unknown[]) => string)(key, ...args)) as typeof message,
    [language],
  );
}

export interface LocalePreferenceInputs {
  readonly uiLocale: string;
  readonly formatLocale: string;
  readonly hourCycle: HourCyclePreference;
  readonly metadataLocale: string;
  readonly collatorLocale: string;
  readonly cjkGlyphVariant: string;
}

export function useAppliedLocales(preferences: LocalePreferenceInputs) {
  const { i18n: instance } = useTranslation('common', { i18n, useSuspense: false });
  const activeUi = resolveUiLocale(preferences.uiLocale);
  useEffect(() => {
    void applyLocaleEnvironment({
      uiLocale: preferences.uiLocale,
      collatorLocale: preferences.collatorLocale,
      cjkGlyphVariant: preferences.cjkGlyphVariant,
    });
  }, [preferences.uiLocale, preferences.collatorLocale, preferences.cjkGlyphVariant]);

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
