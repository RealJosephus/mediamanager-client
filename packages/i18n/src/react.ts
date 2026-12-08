import { useCallback } from 'react';
import { useTranslation } from 'react-i18next';
import { i18n, message } from './index.ts';

export function useMessages() {
  const { i18n: instance } = useTranslation('common', { i18n, useSuspense: false });
  const language = instance.resolvedLanguage ?? instance.language;
  return useCallback(
    ((key: Parameters<typeof message>[0], ...args: unknown[]) =>
      (message as (k: Parameters<typeof message>[0], ...a: unknown[]) => string)(key, ...args)) as typeof message,
    [language],
  );
}
